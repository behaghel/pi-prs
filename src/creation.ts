import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { PullRequestTarget } from "./api.ts";
import { currentBranch, parseGitHubRemote, parsePullRequestUrl } from "./discovery.ts";
import { gh, git } from "./exec.ts";
import { explicitUrl, label, resolveSelection } from "./monitors.ts";
import type { Candidate } from "./poller.ts";

const preference = "pi-prs-auto";
const choices = ["Yes — this PR", "Always — personal default", "No — skip this PR", "Never — block automatic defaults"];

type RepositoryDefault = { repo: string; mode: "on" | "off" | "offer" };
// Unlike PR discovery, authorization must not guess between origin and a fork.
async function checkoutRepo(pi: ExtensionAPI, cwd: string, branch: string) {
  const remotes = (await git(pi, ["remote"], cwd)).split("\n").filter(Boolean);
  const upstream = branch ? await git(pi, ["for-each-ref", "--format=%(upstream:remotename)", `refs/heads/${branch}`], cwd) : "";
  const remote = upstream || (remotes.length === 1 ? remotes[0] : undefined);
  if (!remote || !remotes.includes(remote)) return;
  const url = await git(pi, ["remote", "get-url", "--all", "--", remote], cwd);
  if (/[\r\n]/.test(url)) return;
  const ref = parseGitHubRemote(url);
  if (ref?.host === "github.com" && /^[\w-]+\/[\w.-]+$/.test(ref.repository)) return ref.repository.toLowerCase();
}

const preferenceFile = () => join(getAgentDir(), "pi-prs-auto.json");

// Read at creation time so another running session's choice is respected.
function globalMode() {
  try {
    const value = JSON.parse(readFileSync(preferenceFile(), "utf8"));
    if (value === "on" || value === "off") return value as "on" | "off";
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "offer";
  }
  // Unlike absence, a damaged file could conceal an explicit Never.
  return "unreadable";
}

function saveGlobal(mode: "on" | "off" | "reset") {
  const file = preferenceFile();
  if (mode === "reset") return rmSync(file, {force:true});
  mkdirSync(getAgentDir(), {recursive:true, mode:0o700});
  const temp = `${file}.${randomUUID()}`;
  try {
    writeFileSync(temp, JSON.stringify(mode), {flag:"wx", mode:0o600});
    renameSync(temp, file);
  } finally {
    rmSync(temp, {force:true});
  }
}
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
async function sourceFor(pi: ExtensionAPI, cwd: string, command: string, scoped: boolean): Promise<Source | undefined> {
  const args = command.replace(create, "");
  const remote = /^(?:--repo|-R)\s+([\w-]+\/[\w.-]+)\s+(?:--head|-H)\s+([\w./-]+)(?:\s|$)/.exec(args);
  if (remote) return {repo: remote[1]!.toLowerCase(), branch: remote[2]!};
  if (/(?:^|\s)(?:--repo|--head|-R|-H)(?:\s|=|$)/.test(args)) return;
  const branch = await currentBranch(pi, cwd);
  let repo: string | undefined;
  if (scoped) repo = await checkoutRepo(pi, cwd, branch);
  else {
    if ((await git(pi, ["remote"], cwd)).trim() !== "origin") return;
    const origin = parseGitHubRemote(await git(pi, ["config", "--get", "remote.origin.url"], cwd));
    if (origin?.host === "github.com") repo = origin.repository.toLowerCase();
  }
  if (!repo) return;
  const head = (await git(pi, ["rev-parse", "HEAD"], cwd)).trim();
  if (!branch || !/^[a-f\d]{40}$/.test(head)) return;
  return {repo, branch, head};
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
  pi.registerFlag("pr-auto", {type:"string", description:"Checkout default for verified PR creations: on|offer|off"});
  let repository: RepositoryDefault | undefined;
  let override: string | undefined;
  let context: ExtensionContext | undefined;
  function policy(repo?: string) {
    if (override) return {mode:override, source:"session override"};
    const global = globalMode();
    if (global === "off") return {mode:global, source:"global Never"};
    if (global === "unreadable") return {mode:"offer", source:"unreadable global preference"};
    if (repository && repository.repo === repo) return {mode:repository.mode, source:`repository ${repo}`};
    return {mode:global, source:global === "on" ? "global Always" : "built-in"};
  }
  async function reset(ctx?: ExtensionContext, tree = false) {
    context = ctx?.mode === "tui" ? ctx : undefined;
    attempts.clear();
    pending.length = 0;
    const entry = context?.sessionManager.getBranch().findLast(e => e.type === "custom" && e.customType === preference);
    const saved = entry?.type === "custom" ? entry.data as {session?:string; mode?:string} : undefined;
    override = saved && saved.session === context?.sessionManager.getSessionId() &&
      (saved.mode === "on" || saved.mode === "off" || saved.mode === "offer") ? saved.mode : undefined;
    // Tree navigation restores user choices but must not rebind the launcher default.
    if (tree) return;
    repository = undefined;
    if (!context?.isProjectTrusted()) return;
    const mode = pi.getFlag("pr-auto");
    if (mode === undefined) return;
    if (mode !== "on" && mode !== "offer" && mode !== "off") {
      context.ui.notify("Ignoring invalid --pr-auto; expected on, offer or off", "warning");
      return;
    }
    const start = context;
    const repo = await checkoutRepo(pi, start.cwd, await currentBranch(pi, start.cwd));
    if (context !== start || !start.isProjectTrusted()) return;
    if (repo) repository = {repo, mode};
    else start.ui.notify("Ignoring --pr-auto: cannot identify a unique GitHub.com repository for this checkout", "warning");
  }
  function configure(value: string | undefined, ctx: ExtensionContext) {
    if (value) {
      if (!context?.isProjectTrusted()) return ctx.ui.notify("Use a trusted interactive session", "warning");
      if (value === "reset") {
        try { saveGlobal("reset"); }
        catch { return ctx.ui.notify("Could not reset the global PR preference", "warning"); }
      }
      override = value === "reset" ? undefined : value;
      attempts.clear();
      pending.length = 0;
      pi.appendEntry(preference, {session: context.sessionManager.getSessionId(), mode: override});
    }
    const {mode, source} = policy(repository?.repo);
    const elsewhere = repository && !override ? ` Other repositories: ${policy().mode}.` : "";
    ctx.ui.notify(`PR auto: ${mode} (${source}).${elsewhere} /pr auto offer | on | off sets this session. /pr auto reset clears the global choice and this override. On permits automatic turns, edits, pushes and replies.`, "info");
  }
  pi.on("before_agent_start", event => {
    if (!context?.isProjectTrusted() || policy().mode === "off") return;
    return {systemPrompt: event.systemPrompt +
      "\nFor GitHub PR creation use a standalone gh pr create command, leaving the URL on its own line. For another repository put --repo OWNER/REPO --head BRANCH first. Respect manual opt-outs. Do not claim a watch before checking enrollment."};
  });
  pi.on("tool_call", async (event, ctx) => {
    if (!context || !ctx.isProjectTrusted() || event.toolName !== "bash") return;
    const command = event.input.command;
    if (typeof command !== "string" || !create.test(command) || policy().mode === "off") return;
    const attempt: Attempt = {revision: revision()};
    attempts.set(event.toolCallId, attempt);
    try {
      const source = await sourceFor(pi, ctx.cwd, command, !!repository);
      if (source && policy(source.repo).mode !== "off" && !["main", "master"].includes(source.branch) &&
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
      const parsed = parsePullRequestUrl(url);
      if (!parsed) continue;
      const repo = `${parsed.owner}/${parsed.name}`.toLowerCase();
      const current = () => ctx === context && token === revision() && ctx.isProjectTrusted() && policy(repo).mode !== "off";
      if (!current()) continue;
      const target = {...parsed, url};
      const offer = () => ctx.ui.notify(`Not enrolled. To babysit: /pr watch --babysit ${url}`, "info");
      if (!source || repo !== source.repo) {
        offer();
        continue;
      }
      const verify = async () => {
        const pulls = await open(pi, ctx.cwd, source);
        const pr = pulls?.length === 1 ? pulls[0] : undefined;
        const live = pr?.url === url && await resolveSelection(pi, ctx.cwd, url);
        const local = source.head ? await sourceFor(pi, ctx.cwd, "gh pr create", !!repository) : undefined;
        if (!current()) return;
        if (!pr || !live || live.headRefOid !== pr.headRefOid || pr.headRefName !== source.branch || pr.viewerDidAuthor !== true ||
            pr.isCrossRepository !== false || !/^[a-f\d]{40}$/.test(pr.headRefOid) ||
            (source.head && (source.head !== pr.headRefOid || local?.head !== source.head ||
              local.repo !== source.repo || local.branch !== source.branch)) ||
            !ctx.isIdle() || ctx.hasPendingMessages() || !allow({kind:"creation", subject:label(target), key:url, head:pr.headRefOid, summary:"Verified PR creation"})) return;
        return live.headRefOid;
      };
      try {
        const head = await verify();
        if (!current()) continue;
        if (!head) { offer(); continue; }
        if (policy(repo).mode === "offer") {
          if (!ctx.hasUI || !ctx.ui.select) { offer(); continue; }
          const answer = await ctx.ui.select(
            `Babysit ${label(target)}? Allows automatic turns, edits, pushes and replies.`, [...choices]);
          if (!current()) continue;
          if (answer === choices[1] || answer === choices[3]) {
            try {
              saveGlobal(answer === choices[1] ? "on" : "off");
              if (override) {
                override = undefined;
                pi.appendEntry(preference, {session: ctx.sessionManager.getSessionId()});
              }
              ctx.ui.notify("Global PR choice saved. /pr auto to inspect the effective setting.", "info");
            } catch { ctx.ui.notify("Could not save global choice; applying to this PR only", "warning"); }
          }
          if (answer !== choices[0] && answer !== choices[1]) continue;
          // The dialog may have been open while the PR, checkout or hold changed.
          const confirmed = await verify();
          if (!current()) continue;
          if (confirmed !== head) { offer(); continue; }
        }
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
