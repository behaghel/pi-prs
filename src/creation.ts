import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { PullRequestTarget } from "./api.ts";
import { currentBranch, parseGitHubRemote, parsePullRequestUrl } from "./discovery.ts";
import { gh, git } from "./exec.ts";
import { explicitUrl, label, resolveSelection } from "./monitors.ts";
import type { Candidate } from "./poller.ts";

const preference = "pi-prs-auto";
const create = /^\s*(?:devenv\s+(?:-q\s+|--quiet\s+)?shell\s+--\s+)?gh\s+pr\s+create(?:\s+|$)/;
const query = `query($owner:String!,$name:String!,$branch:String!){
  repository(owner:$owner,name:$name){pullRequests(states:OPEN,headRefName:$branch,first:2){
    nodes{url headRefName headRefOid viewerDidAuthor isCrossRepository}
  }}
}`;
type Source = { repo: string; branch: string; head?: string };
type Attempt = { revision: number; source?: Source };

// Remote creation requires an explicit, literal repository and branch. Never
// evaluate shell fragments or derive the intended repository from tool output.
async function sourceFor(pi: ExtensionAPI, cwd: string, command: string): Promise<Source | undefined> {
  const args = command.replace(create, "");
  const remote = /^(?:--repo|-R)\s+([\w-]+\/[\w.-]+)\s+(?:--head|-H)\s+([\w./-]+)(?:\s|$)/.exec(args);
  if (remote) return {repo: remote[1]!.toLowerCase(), branch: remote[2]!};
  if (/(?:^|\s)(?:--repo|--head|-R|-H)(?:\s|=|$)/.test(args)) return;
  if ((await git(pi, ["remote"], cwd)).trim() !== "origin") return;
  const origin = parseGitHubRemote(await git(pi, ["config", "--get", "remote.origin.url"], cwd));
  if (origin?.host !== "github.com") return;
  const branch = await currentBranch(pi, cwd);
  const head = (await git(pi, ["rev-parse", "HEAD"], cwd)).trim();
  if (!branch || !/^[a-f\d]{40}$/.test(head)) return;
  return {repo: `${origin.owner}/${origin.name}`.toLowerCase(), branch, head};
}

async function open(pi: ExtensionAPI, cwd: string, source: Source) {
  const [owner, name] = source.repo.split("/");
  const result = await gh(pi, ["api", "graphql", "--hostname", "github.com", "-f", `query=${query}`,
    "-f", `owner=${owner}`, "-f", `name=${name}`, "-f", `branch=${source.branch}`], cwd);
  if (result.code !== 0) return;
  const response = JSON.parse(result.stdout);
  const nodes = response.data?.repository?.pullRequests?.nodes;
  if (!response.errors && Array.isArray(nodes)) return nodes;
}

export function creation(pi: ExtensionAPI, revision: () => number,
  allow: (candidate: Candidate) => boolean, enroll: (target: PullRequestTarget) => boolean) {
  const attempts = new Map<string, Attempt>();
  const pending: (Attempt & {url: string})[] = [];
  let mode = "offer";
  let context: ExtensionContext | undefined;
  function reset(ctx?: ExtensionContext) {
    context = ctx?.mode === "tui" ? ctx : undefined;
    attempts.clear();
    pending.length = 0;
    const entry = context?.sessionManager.getBranch().findLast(e => e.type === "custom" && e.customType === preference);
    const saved = entry?.type === "custom" ? entry.data as {session?:string; mode?:string} : undefined;
    mode = saved && saved.session === context?.sessionManager.getSessionId() &&
      (saved.mode === "on" || saved.mode === "off") ? saved.mode : "offer";
  }
  function configure(value: string | undefined, ctx: ExtensionContext) {
    if (value) {
      if (!context?.isProjectTrusted()) return ctx.ui.notify("Use a trusted interactive session", "warning");
      mode = value;
      attempts.clear();
      pending.length = 0;
      pi.appendEntry(preference, {session: context.sessionManager.getSessionId(), mode});
    }
    ctx.ui.notify(`PR auto: ${mode}. /pr auto offer | on | off. On permits review and CI turns, edits, pushes and replies for verified creations.`, "info");
  }
  pi.on("before_agent_start", event => {
    if (!context?.isProjectTrusted() || mode === "off") return;
    return {systemPrompt: event.systemPrompt +
      "\nFor GitHub PR creation use a standalone gh pr create command, leaving the URL on its own line. For another repository put --repo OWNER/REPO --head BRANCH first. Respect manual opt-outs. Do not claim a watch before checking enrollment."};
  });
  pi.on("tool_call", async (event, ctx) => {
    if (!context || mode === "off" || !ctx.isProjectTrusted() || event.toolName !== "bash") return;
    const command = event.input.command;
    if (typeof command !== "string" || !create.test(command)) return;
    const attempt: Attempt = {revision: revision()};
    attempts.set(event.toolCallId, attempt);
    if (mode !== "on") return;
    try {
      const source = await sourceFor(pi, ctx.cwd, command);
      if (source && !["main", "master"].includes(source.branch) &&
          (await open(pi, ctx.cwd, source))?.length === 0) attempt.source = source;
    } catch { /* An uncertain creation can only offer manual selection. */ }
  });
  pi.on("tool_result", event => {
    const attempt = attempts.get(event.toolCallId);
    attempts.delete(event.toolCallId);
    if (!attempt || event.toolName !== "bash" || event.isError) return;
    const urls = event.content.flatMap(c => c.type === "text" ? c.text.split(/\r?\n/).map(s => s.trim()).filter(explicitUrl) : []);
    if (urls.length === 1) pending.push({...attempt, url: urls[0]!});
  });
  async function settle(aborted: boolean) {
    const ctx = context;
    const batch = pending.splice(0);
    attempts.clear();
    if (!ctx || aborted) return;
    for (const {source, url, revision: token} of batch) {
      const current = () => ctx === context && token === revision() && ctx.isProjectTrusted() && mode !== "off";
      if (!current()) continue;
      const parsed = parsePullRequestUrl(url);
      if (!parsed) continue;
      const target = {...parsed, url};
      const offer = () => ctx.ui.notify(`Not enrolled. To babysit: /pr watch --babysit ${url}`, "info");
      if (!source || mode !== "on" || `${target.owner}/${target.name}`.toLowerCase() !== source.repo) {
        offer();
        continue;
      }
      try {
        const pulls = await open(pi, ctx.cwd, source);
        const pr = pulls?.length === 1 ? pulls[0] : undefined;
        const live = pr?.url === url && await resolveSelection(pi, ctx.cwd, url);
        const local = source.head ? await sourceFor(pi, ctx.cwd, "gh pr create") : undefined;
        if (!current()) continue;
        if (!pr || !live || live.headRefOid !== pr.headRefOid || pr.headRefName !== source.branch || pr.viewerDidAuthor !== true ||
            pr.isCrossRepository !== false || !/^[a-f\d]{40}$/.test(pr.headRefOid) ||
            (source.head && (source.head !== pr.headRefOid || local?.head !== source.head ||
              local.repo !== source.repo || local.branch !== source.branch)) ||
            !ctx.isIdle() || ctx.hasPendingMessages() || !allow({kind:"creation", subject:label(target), key:url, head:pr.headRefOid, summary:"Verified PR creation"})) {
          offer();
          continue;
        }
        if (!current()) continue;
        if (!enroll(target)) {
          ctx.ui.notify(`Already watching ${label(target)}. Check /pr list for the current mode.`, "info");
          continue;
        }
        ctx.ui.notify(`Babysitting ${label(target)} · /pr list to inspect`, "info");
        pi.events.emit("pi-prs:created", target);
      } catch { if (current()) offer(); }
    }
  }
  return {reset, configure, settle};
}
