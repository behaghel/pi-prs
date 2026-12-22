import assert from "node:assert/strict";
import test from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { captureAttention, checkAttention } from "./attention.ts";

const url = "https://github.com/acme/backend/pull/42";
const other = "https://github.com/acme/frontend/pull/42";
const head = "a".repeat(40);
const target = {host:"github.com", owner:"acme", name:"backend", number:42, url};
const checkout = {repository:"acme/backend", branch:"topic", head, url};
const row = (url:string) => ({url, babysit:true, independent:true});
function saved(...urls:string[]) {
  const session = SessionManager.inMemory();
  session.appendCustomEntry("pi-prs-deferred-watches", urls.map(row));
  return session;
}
function snapshot(session:SessionManager) {
  const ticket = captureAttention(session.getBranch(), checkout);
  assert.ok(ticket);
  return JSON.parse(JSON.stringify(ticket));
}
function github(options: {state?:string; conflict?:boolean; author?:string; fail?:string; ci?:boolean; replaced?:boolean; moved?:boolean} = {}) {
  return async (command:string, args:string[]) => {
    assert.equal(command,"gh");
    const response = (data:unknown) => ({code:0, stdout:JSON.stringify(data), stderr:""});
    if (args[0] === "pr") {
      if (args[2] === options.fail) return {code:1, stdout:"", stderr:"offline"};
      return response({url:options.replaced ? other : args[2], number:42, state:options.state ?? "OPEN",
        headRefOid:options.moved ? "b".repeat(40) : head, mergeStateStatus:options.conflict ? "DIRTY" : "CLEAN",
        statusCheckRollup:options.ci ? [{__typename:"CheckRun",name:"test",status:"COMPLETED",conclusion:"FAILURE",detailsUrl:"https://ci.example/test"}] : []});
    }
    assert.equal(args[0],"api");
    return response({data:{viewer:{login:"self"},repository:{pullRequest:{state:options.state ?? "OPEN",
      reviewThreads:{nodes:options.author ? [{isResolved:false,comments:{nodes:[{id:"r1",body:"finding",author:{login:options.author},url:`${url}#discussion_r1`,createdAt:"2026-01-01T00:00:00Z"}]}}] : []}}}}});
  };
}

test("only current babysat watches qualify, with explicit URL authority for other repositories", () => {
  const s = saved(other);
  s.appendCustomEntry("pi-prs-deferred-watches", [{url:other,babysit:true}, {...row(url),babysit:false},row("https://example.org/a/b/pull/42")]);
  assert.equal(captureAttention(s.getBranch(),checkout),undefined);
  s.appendCustomEntry("pi-prs-deferred-watches", [row(url),row(other),row(url)]);
  assert.equal(snapshot(s).watches.length,2);
  assert.equal(captureAttention(s.getBranch())?.watches.length,2);
});

test("one decision across repositories, isolated errors, exact identities and no acknowledgement", async () => {
  const s = saved(url,other);
  const ticket = snapshot(s);
  const before = JSON.stringify(ticket);
  for (let i=0;i<2;i++) assert.equal(await checkAttention(ticket,"/tmp",github({fail:url,author:"reviewer"})),"ready");
  assert.equal(JSON.stringify(ticket),before);
  assert.equal(await checkAttention(ticket,"/tmp",github({fail:url})),"retry");
  assert.equal(await checkAttention(snapshot(saved(url)),"/tmp",github({replaced:true,ci:true})),"retry");
  assert.equal(await checkAttention(ticket,"/tmp",github({author:"self"})),"waiting");
  assert.equal(await checkAttention(ticket,"/tmp",github({ci:true})),"ready");
  assert.equal(await checkAttention(ticket,"/tmp",github({state:"CLOSED"})),"closed");
});

test("delivered review, conflict and merge are scoped to one target and revision", async () => {
  const s = saved(url);
  s.appendCustomMessageEntry("pi-prs-review-feedback","",true,{protocol:1, source:"pi-prs",target,feedback:[{id:"r1"}]});
  s.appendCustomMessageEntry("pi-prs-merge-conflict","",true,{url,head});
  assert.equal(await checkAttention(snapshot(s),"/tmp",github({author:"reviewer",conflict:true})),"waiting");
  assert.equal(await checkAttention(snapshot(s),"/tmp",github({conflict:true,moved:true})),"ready");
  assert.equal(await checkAttention(snapshot(s),"/tmp",github({state:"MERGED"})),"ready");
  s.appendCustomMessageEntry("pi-prs-merged","",true,{url,head});
  assert.equal(await checkAttention(snapshot(s),"/tmp",github({state:"MERGED"})),"closed");
  s.appendCustomEntry("pi-prs-deferred-watches",[row(url),row(other)]);
  assert.equal(await checkAttention(snapshot(s),"/tmp",github({author:"reviewer"})),"ready");
});

test("checkout watch requires uninterrupted delegation and binding, but merge is not a head update", async () => {
  const s = SessionManager.inMemory();
  const id = s.appendCustomEntry("pi-prs-watch-state",{version:1,target});
  assert.equal(captureAttention(s.getBranch(),checkout),undefined);
  s.appendCustomMessageEntry("pi-prs-babysit","",true);
  assert.equal(captureAttention(s.getBranch(),{...checkout,url:other}),undefined);
  assert.equal(await checkAttention(snapshot(s),"/tmp",github({moved:true,ci:true})),"waiting");
  assert.equal(await checkAttention(snapshot(s),"/tmp",github({state:"MERGED"})),"ready");
  const discover = (match:boolean) => async (cmd:string,args:string[]) => {
    if (cmd === "git") return {code:0,stderr:"",stdout:args.includes("config")
      ? "remote.origin.url https://github.com/acme/backend.git" : "origin/topic"};
    if (args.includes("branch=topic")) {
      const pr = {number:42,url:match ? url : other,state:"OPEN",headRefOid:head,
        mergeStateStatus:"DIRTY",headRepositoryOwner:{login:"acme"}};
      return {code:0,stderr:"",stdout:JSON.stringify({data:{repository:{open:{nodes:[pr]}}}})};
    }
    return github({conflict:true})(cmd,args);
  };
  assert.equal(await checkAttention(snapshot(s),"/tmp",discover(false)),"retry");
  assert.equal(await checkAttention(snapshot(s),"/tmp",discover(true)),"ready");
  s.appendCustomMessageEntry("pr-merge-conflict","",true,{watch:id,head});
  assert.equal(await checkAttention(snapshot(s),"/tmp",discover(true)),"waiting");
  s.appendCustomEntry("pi-prs-watch-state",{version:1,target:null});
  assert.equal(captureAttention(s.getBranch(),checkout),undefined);
});
