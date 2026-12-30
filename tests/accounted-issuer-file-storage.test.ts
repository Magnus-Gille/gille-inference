import { afterEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs/promises";
import { constants } from "node:fs";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createAccountedIssuerPersistence, canonicalNative } from "../src/homeserver/accounted-host-issuer.js";
import { ACCOUNTED_JOURNAL_MAX_REVISION, encodeInitialAccountedIssuerFileRecord, openAccountedIssuerFileStorage } from "../src/homeserver/accounted-issuer-file-storage.js";

const hooks = vi.hoisted(() => ({rename: null as null | ((a: string,b: string) => Promise<void>), sync: null as null | ((path: string) => void), syncAsync: null as null | ((path: string) => Promise<void>), completionRace:false, completionWriteFail:false, lstat: null as null | ((path: string, stat: any) => any)}));
vi.mock("node:fs/promises", async original => {
  const actual = await original<typeof import("node:fs/promises")>();
  return {...actual,
    lstat: async (...a: any[]) => {const s=await (actual.lstat as any)(...a);return hooks.lstat?hooks.lstat(String(a[0]),s):s;},
    rename: async (a: any,b: any) => {
      if(hooks.completionRace && String(b).endsWith('.commit')){hooks.completionRace=false;await actual.writeFile(b,'newer-not-ours',{mode:0o600,flag:'wx'});}
      if(hooks.rename) await hooks.rename(String(a),String(b)); return actual.rename(a,b);
    },
    open: async (...args: Parameters<typeof actual.open>) => {
      if(hooks.completionRace && String(args[0]).endsWith('.commit') && typeof args[1]==='number' && (args[1]&constants.O_CREAT)) {hooks.completionRace=false;await actual.writeFile(args[0],'newer-not-ours',{mode:0o600,flag:'wx'});}
      const h = await actual.open(...args), sync = h.sync.bind(h);
      const write=h.writeFile.bind(h);h.writeFile=async(...a)=>{if(hooks.completionWriteFail&&String(args[0]).endsWith('.commit'))throw Error('synthetic completion-write failure');return write(...a);};
      h.sync = async () => {hooks.sync?.(String(args[0])); await hooks.syncAsync?.(String(args[0])); return sync();}; return h;
    },
  };
});
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const H = (s: string) => s.repeat(64);
const ownerUid = process.getuid!();
const owned: {path:string;dev:number;ino:number}[] = [];
const handles: {close():Promise<void>}[] = [];
async function root() {
  if (!ownerUid) throw Error("unprivileged tests only");
  const path = await fs.mkdtemp(join(await fs.realpath("/tmp"), "accounted-cas-test-")); await fs.chmod(path,0o700);
  const s = await fs.lstat(path); owned.push({path,dev:s.dev,ino:s.ino}); return path;
}
async function seeded(state: unknown = {value:0}) {
  const directory = await root(), initial = encodeInitialAccountedIssuerFileRecord(state);
  await fs.writeFile(join(directory,"journal.json"),initial.bytes,{mode:0o600,flag:"wx"});
  const options = {directory, ownerUid, initialVersion:initial.version};
  const backend = await openAccountedIssuerFileStorage(options); handles.push(backend);
  return {directory,initial,options,backend,signal:new AbortController().signal};
}
afterEach(async () => {
  hooks.rename=null;hooks.sync=null;hooks.syncAsync=null;hooks.lstat=null;hooks.completionRace=false;hooks.completionWriteFail=false;
  for (const h of handles.splice(0)) await h.close();
  for (const r of owned.splice(0)) {
    const s = await fs.lstat(r.path);
    if(s.isSymbolicLink() || s.dev!==r.dev || s.ino!==r.ino || s.uid!==ownerUid) throw Error("refuse cleanup of replaced test root");
    await fs.rm(r.path,{recursive:true});
  }
});
const ROOT_SKIP = ownerUid === 0;
if (ROOT_SKIP) console.warn("accounted-issuer-file-storage: skipped as root: these tests exercise owner-only file permissions, which root bypasses; run them as an unprivileged user (INFER-513)");
describe.skipIf(ROOT_SKIP)("LOCAL physical-file issuer CAS backend", () => {
  it("persists CAS state and a new opaque version through close/reopen", async () => {
    const f=await seeded();const before=await f.backend.storage.read(f.signal);
    expect(before).toEqual({version:f.initial.version,state:{value:0}});
    expect(await f.backend.storage.compareAndSwap(before.version,{value:1},f.signal)).toBe(true);
    await f.backend.close(); const reopened=await openAccountedIssuerFileStorage(f.options);handles.push(reopened);
    const after=await reopened.storage.read(f.signal);expect(after.state).toEqual({value:1});expect(after.version).not.toBe(before.version);
    expect(await reopened.storage.compareAndSwap(before.version,{value:2},f.signal)).toBe(false);
  });
  it("content ABA never revives an earlier version", async () => {
    const f=await seeded();expect(await f.backend.storage.compareAndSwap(f.initial.version,{value:1},f.signal)).toBe(true);
    const middle=await f.backend.storage.read(f.signal);expect(await f.backend.storage.compareAndSwap(middle.version,{value:0},f.signal)).toBe(true);
    const last=await f.backend.storage.read(f.signal);expect(last.state).toEqual({value:0});expect(last.version).not.toBe(f.initial.version);
    expect(await f.backend.storage.compareAndSwap(f.initial.version,{value:99},f.signal)).toBe(false);
  });
  it("rolling the state file back to accepted bootstrap bytes cannot erase completed claims", async()=>{
    const f=await seeded();expect(await f.backend.storage.compareAndSwap(f.initial.version,{value:1},f.signal)).toBe(true);
    await f.backend.close();await fs.writeFile(join(f.directory,'journal.json'),f.initial.bytes);
    await expect(openAccountedIssuerFileStorage(f.options)).rejects.toThrow();
  });
  it("rejects a different bootstrap payload even when otherwise well formed", async()=>{
    const f=await seeded();await f.backend.close();const replacement=encodeInitialAccountedIssuerFileRecord({value:9});
    await fs.writeFile(join(f.directory,'journal.json'),replacement.bytes);await expect(openAccountedIssuerFileStorage(f.options)).rejects.toThrow();
  });
  it("finite revision ceiling refuses before acquiring another lock", async()=>{
    const f=await seeded();await f.backend.close();const raw=JSON.parse(f.initial.bytes);
    Object.assign(raw,{revision:String(ACCOUNTED_JOURNAL_MAX_REVISION),originVersion:f.initial.version,parentVersion:H('9')});const bytes=canonicalNative(raw),version=sha('gille-inference/accounted/file-journal/v1\n'+bytes);
    await fs.writeFile(join(f.directory,'journal.json'),bytes);const receipt=canonicalNative({schemaVersion:1,originVersion:f.initial.version,oldVersion:H('9'),newVersion:version,revision:String(ACCOUNTED_JOURNAL_MAX_REVISION)});
    for(const ext of ['lock','commit'])await fs.writeFile(join(f.directory,`journal-${H('9')}.${ext}`),receipt,{mode:0o600,flag:'wx'});
    const reopened=await openAccountedIssuerFileStorage(f.options);handles.push(reopened);const names=await fs.readdir(f.directory);
    await expect(reopened.storage.compareAndSwap(version,{value:1},f.signal)).rejects.toMatchObject({code:'journal_full',journalUnchanged:true});expect(await fs.readdir(f.directory)).toEqual(names);
  });
  it("never initializes a missing journal", async () => {
    const directory=await root();await expect(openAccountedIssuerFileStorage({directory,ownerUid,initialVersion:H("1")})).rejects.toThrow();
    expect(await fs.readdir(directory)).toEqual([]);
  });
  it.each(["duplicate","malformed","oversize","unknown-version","wrong-origin"])("rejects %s disk state without changing it", async kind=>{
    const f=await seeded();await f.backend.close();
    const raw=kind==="duplicate"?'{"schemaVersion":1,"schemaVersion":1}':kind==="malformed"?'{':kind==="oversize"?'x'.repeat(525000):kind==="unknown-version"?'{}':f.initial.bytes.replace('"0"','"1"');
    await fs.writeFile(join(f.directory,"journal.json"),raw);await expect(openAccountedIssuerFileStorage(f.options)).rejects.toThrow();
    expect(await fs.readFile(join(f.directory,"journal.json"),"utf8")).toBe(raw);
  });
  it.each(["symlink","hardlink","mode"])("refuses an unsafe %s journal", async kind=>{
    const f=await seeded();await f.backend.close();const state=join(f.directory,"journal.json");
    if(kind==="symlink"){await fs.rename(state,join(f.directory,"original"));await fs.symlink("original",state);}
    if(kind==="hardlink")await fs.link(state,join(f.directory,"alias"));
    if(kind==="mode")await fs.chmod(state,0o644);
    await expect(openAccountedIssuerFileStorage(f.options)).rejects.toThrow();
  });
  it("rejects wrong owner and unsafe directory modes", async()=>{
    const f=await seeded();await expect(openAccountedIssuerFileStorage({...f.options,ownerUid:0})).rejects.toThrow();
    await fs.chmod(f.directory,0o777);await expect(f.backend.storage.read(f.signal)).rejects.toThrow();await fs.chmod(f.directory,0o700);
  });
  it("existing crash lock is retained and cannot rearm", async()=>{
    const f=await seeded(),name=`journal-${f.initial.version}.lock`;
    await fs.writeFile(join(f.directory,name),'partial',{mode:0o600,flag:"wx"});
    await expect(f.backend.storage.read(f.signal)).rejects.toThrow();
    await expect(f.backend.storage.compareAndSwap(f.initial.version,{value:1},f.signal)).rejects.toThrow();
    expect(await fs.readFile(join(f.directory,name),"utf8")).toBe('partial');
  });
  it("a rival mid-transition is transition_in_progress at every step, and never blamed on this call", async()=>{
    const f=await seeded();const seen:Record<string,string[]>={};
    const observe=async(step:string)=>{seen[step]=[];
      for(const call of [()=>f.backend.storage.read(f.signal),()=>f.backend.storage.compareAndSwap(f.initial.version,{value:9},f.signal)])
        seen[step].push(await call().then(()=>'ok',e=>`${e.code}:${e.journalUnchanged}`));};
    const rival=await openAccountedIssuerFileStorage(f.options);handles.push(rival);
    let busy=false;
    hooks.rename=async()=>{if(!busy){busy=true;await observe('locked');}};
    expect(await rival.storage.compareAndSwap(f.initial.version,{value:1},f.signal)).toBe(true);hooks.rename=null;
    expect(seen.locked).toEqual(['transition_in_progress:true','transition_in_progress:true']);
    // Replaced but not yet completed, with the completion receipt absent, empty and cut short.
    const receipt=join(f.directory,`journal-${f.initial.version}.commit`),text=await fs.readFile(receipt,'utf8');
    await fs.unlink(receipt);await observe('absent');
    for(const part of ['',text.slice(0,40)]){await fs.writeFile(receipt,part,{mode:0o600});await observe('part'+part.length);}
    for(const step of ['absent','part0','part40'])expect(seen[step]).toEqual(['transition_in_progress:true','transition_in_progress:true']);
    await fs.writeFile(receipt,'foreign',{mode:0o600});await observe('foreign');
    expect(seen.foreign).toEqual(['transition_incomplete:true','transition_incomplete:true']);
  });
  it.each([0,10,60,200])("a rival's lock cut at %i bytes is in progress, a foreign one is quarantined", async cut=>{
    const f=await seeded(),lock=join(f.directory,`journal-${f.initial.version}.lock`);
    const text=canonicalNative({schemaVersion:1,originVersion:f.initial.version,oldVersion:f.initial.version,newVersion:H('9'),revision:'1'});
    await fs.writeFile(lock,text.slice(0,cut),{mode:0o600});
    await expect(f.backend.storage.read(f.signal)).rejects.toMatchObject({code:'transition_in_progress',journalUnchanged:true});
    await expect(openAccountedIssuerFileStorage(f.options)).rejects.toMatchObject({code:'transition_in_progress'});
    await fs.writeFile(lock,text.slice(0,cut)+'!',{mode:0o600});
    await expect(f.backend.storage.read(f.signal)).rejects.toMatchObject({code:'journal_quarantined'});
  });
  it.each([[0xef,0xbb,0xbf],[0xff]])("receipts holding non-protocol bytes %j are foreign, not a rival's prefix", async(...bytes)=>{
    const f=await seeded(),lock=join(f.directory,`journal-${f.initial.version}.lock`),raw=Buffer.from(bytes.filter(b=>typeof b==='number'));
    await fs.writeFile(lock,raw,{mode:0o600});
    await expect(f.backend.storage.read(f.signal)).rejects.toMatchObject({code:'journal_quarantined'});await fs.unlink(lock);
    expect(await f.backend.storage.compareAndSwap(f.initial.version,{value:1},f.signal)).toBe(true);
    await fs.writeFile(join(f.directory,`journal-${f.initial.version}.commit`),raw);
    await expect(f.backend.storage.read(f.signal)).rejects.toMatchObject({code:'transition_incomplete'});
  });
  it("the replaced journal's unlinked inode, seen during the rival's rename, is in progress", async()=>{
    const f=await seeded(),text=canonicalNative({schemaVersion:1,originVersion:f.initial.version,oldVersion:f.initial.version,newVersion:H('9'),revision:'1'});
    await fs.writeFile(join(f.directory,`journal-${f.initial.version}.lock`),text,{mode:0o600});
    // lstat can return the old inode with no links left. Only the re-check after a refusal is the third look.
    let looks=0;hooks.lstat=(path,stat)=>path.endsWith('/journal.json')&&++looks===3?Object.assign(Object.create(Object.getPrototypeOf(stat)),stat,{nlink:0n}):stat;
    await expect(f.backend.storage.read(f.signal)).rejects.toMatchObject({code:'transition_in_progress',journalUnchanged:true});expect(looks).toBe(3);
  });
  it("a journal replaced while it is being inspected is in progress, not damage", async()=>{
    const f=await seeded(),rival=await openAccountedIssuerFileStorage(f.options);handles.push(rival);
    expect(await rival.storage.compareAndSwap(f.initial.version,{value:1},f.signal)).toBe(true);
    const {version}=await rival.storage.read(f.signal);let once=true,won:boolean|undefined;
    // The reader syncs the parent's receipts mid-inspection; let the rival complete a whole transition there.
    const lockPath=join(f.directory,`journal-${f.initial.version}.lock`);
    hooks.syncAsync=async p=>{if(once&&p===lockPath){once=false;won=await rival.storage.compareAndSwap(version,{value:2},f.signal);}};
    await expect(f.backend.storage.read(f.signal)).rejects.toMatchObject({code:'transition_in_progress',journalUnchanged:true});hooks.syncAsync=null;
    expect(won).toBe(true);expect((await f.backend.storage.read(f.signal)).state).toEqual({value:2});
  });
  it("cancelling at any step reports unchanged exactly when no lock was created", async()=>{
    const outcomes=new Set<boolean>();let finished=false;
    for(let stopAt=1;!finished;stopAt++){
      const f=await seeded();let checks=0;
      const signal={throwIfAborted(){if(++checks===stopAt)throw Error('cancelled');}} as unknown as AbortSignal;
      const error:any=await f.backend.storage.compareAndSwap(f.initial.version,{value:1},signal).then(()=>null,e=>e);
      if(error===null){finished=true;break;}
      const locked=(await fs.readdir(f.directory)).some(n=>n.endsWith('.lock'));
      expect([stopAt,error.journalUnchanged]).toEqual([stopAt,!locked]);outcomes.add(locked);
    }
    expect(outcomes).toEqual(new Set([false,true]));
    // One fsync-bound store per step: ~3 s on a normal CI disk, over 5 s on a slow one.
    // Timing out here also leaks this loop into the hooks of the tests that follow.
  },30_000);
  it("a failure after the lock is never reported as unchanged", async()=>{
    const f=await seeded();hooks.sync=p=>{if(p.endsWith('.tmp'))throw Error("synthetic fsync failure");};
    await expect(f.backend.storage.compareAndSwap(f.initial.version,{value:1},f.signal)).rejects.toMatchObject({code:'storage_outcome_unresolved',journalUnchanged:false});
  });
  it("failure before journal replacement leaves a lock; reopening refuses", async()=>{
    const f=await seeded();hooks.rename=async(_a,b)=>{if(b.endsWith('/journal.json'))throw Error("synthetic disk full");};
    await expect(f.backend.storage.compareAndSwap(f.initial.version,{value:1},f.signal)).rejects.toThrow();hooks.rename=null;
    expect(await fs.readFile(join(f.directory,"journal.json"),"utf8")).toBe(f.initial.bytes);
    await expect(openAccountedIssuerFileStorage(f.options)).rejects.toThrow();
  });
  it("failure after journal rename but before sealed completion never resumes", async()=>{
    const f=await seeded();hooks.completionWriteFail=true;
    await expect(f.backend.storage.compareAndSwap(f.initial.version,{value:1},f.signal)).rejects.toThrow();hooks.completionWriteFail=false;
    expect(await fs.readFile(join(f.directory,"journal.json"),"utf8")).not.toBe(f.initial.bytes);
    await expect(openAccountedIssuerFileStorage(f.options)).rejects.toThrow();
  });
  it("never overwrites a concurrently appearing completion receipt", async()=>{
    const f=await seeded();hooks.completionRace=true;
    await expect(f.backend.storage.compareAndSwap(f.initial.version,{value:1},f.signal)).rejects.toThrow();
    expect(await fs.readFile(join(f.directory,`journal-${f.initial.version}.commit`),'utf8')).toBe('newer-not-ours');
  });
  it("sync failure retains uncertain state and never returns success", async()=>{
    const f=await seeded();hooks.sync=p=>{if(p.endsWith('.tmp'))throw Error("synthetic fsync failure");};
    await expect(f.backend.storage.compareAndSwap(f.initial.version,{value:1},f.signal)).rejects.toThrow();hooks.sync=null;
    await expect(openAccountedIssuerFileStorage(f.options)).rejects.toThrow();
  });
  it("explicit readback reconciles complete bytes after a lost completion sync acknowledgement", async()=>{
    const f=await seeded();hooks.sync=p=>{if(p.endsWith('.commit'))throw Error('lost completion sync receipt');};
    await expect(f.backend.storage.compareAndSwap(f.initial.version,{value:1},f.signal)).rejects.toThrow();hooks.sync=null;await f.backend.close();
    const reopened=await openAccountedIssuerFileStorage(f.options);handles.push(reopened);expect((await reopened.storage.read(f.signal)).state).toEqual({value:1});
    expect(await reopened.storage.compareAndSwap(f.initial.version,{value:2},f.signal)).toBe(false);
    expect((await fs.readdir(f.directory)).filter(n=>n.endsWith('.lock'))).toHaveLength(1);
  });
  it("abort before mutation creates no files and closed handles refuse", async()=>{
    const f=await seeded(), c=new AbortController();c.abort();
    await expect(f.backend.storage.compareAndSwap(f.initial.version,{value:1},c.signal)).rejects.toThrow();
    expect(await fs.readdir(f.directory)).toEqual(['journal.json']);await f.backend.close();await expect(f.backend.storage.read(f.signal)).rejects.toThrow();
  });
  it("rejects a substituted directory and preserves unrelated files", async()=>{
    const f=await seeded(),old=f.directory+'-saved';await fs.rename(f.directory,old);await fs.mkdir(f.directory,{mode:0o700});
    await fs.writeFile(join(f.directory,"unrelated"),'keep',{mode:0o600});
    try {await expect(f.backend.storage.compareAndSwap(f.initial.version,{value:1},f.signal)).rejects.toThrow();expect(await fs.readdir(f.directory)).toEqual(['unrelated']);}
    finally {await fs.unlink(join(f.directory,"unrelated"));await fs.rmdir(f.directory);await fs.rename(old,f.directory);}
  });
  it("exposes its pinned directory identity and refuses a persistent replacement holding a valid journal", async()=>{
    const f=await seeded();
    const original=await fs.lstat(f.directory,{bigint:true});
    expect(f.backend.directoryIdentity).toEqual({device:original.dev.toString(),inode:original.ino.toString()});
    const old=f.directory+'-saved';await fs.rename(f.directory,old);await fs.mkdir(f.directory,{mode:0o700});
    await fs.writeFile(join(f.directory,"journal.json"),f.initial.bytes,{mode:0o600,flag:"wx"});
    try{
      await expect(f.backend.storage.read(f.signal)).rejects.toMatchObject({code:'directory_changed'});
      await expect(f.backend.storage.compareAndSwap(f.initial.version,{value:1},f.signal)).rejects.toMatchObject({code:'directory_changed'});
      // The replacement is neither adopted nor mutated: only its valid journal remains.
      expect(await fs.readdir(f.directory)).toEqual(['journal.json']);
      expect(await fs.readFile(join(f.directory,"journal.json"),'utf8')).toBe(f.initial.bytes);
    }finally{
      await fs.rm(f.directory,{recursive:true});await fs.rename(old,f.directory);
    }
  });
  it("cannot publish an admission", async()=>{
    const f=await seeded();await expect(f.backend.storage.publishOnce('a'.repeat(32),'{}','1000',f.signal)).rejects.toThrow();expect(await fs.readdir(f.directory)).toEqual(['journal.json']);
  });
  it("rejects oversized/coercing new state before any file mutation", async()=>{
    const f=await seeded();let hits=0;const value={get input(){hits++;return 1;}};
    await expect(f.backend.storage.compareAndSwap(f.initial.version,value,f.signal)).rejects.toThrow();expect(hits).toBe(0);
    await expect(f.backend.storage.compareAndSwap(f.initial.version,{value:'x'.repeat(524289)},f.signal)).rejects.toThrow();expect(await fs.readdir(f.directory)).toEqual(['journal.json']);
  });
  it("physical persisted reservation still blocks reuse through a fresh issuer instance", async()=>{
    const state={schemaVersion:1,hostBootIdSha256:H('1'),observerInstanceSha256:H('2'),lastSequence:0,seenEvidenceDigests:[],seenAttempts:[],claims:[]};
    const f=await seeded(state),binding={challengeDigest:H('3'),requestDigest:H('4'),nativeAttemptId:'a'.repeat(32),requestId:'11111111-1111-4111-8111-111111111111',policyAttemptId:'22222222-2222-4222-8222-222222222222',issuerReleaseDigest:H('5')};
    expect(await createAccountedIssuerPersistence(f.backend.storage,{observerInstanceSha256:H('2')}).reserve(binding,H('1'),f.signal)).not.toBeNull();await f.backend.close();
    const reopened=await openAccountedIssuerFileStorage(f.options);handles.push(reopened);expect(await createAccountedIssuerPersistence(reopened.storage,{observerInstanceSha256:H('2')}).reserve(binding,H('1'),f.signal)).toBeNull();
  });
  it("two bounded real child processes have exactly one CAS winner", async()=>{
    const f=await seeded();await f.backend.close();
    const run=(value:number)=>new Promise<any>((resolve,reject)=>{
      const child=spawn(process.execPath,['--import','tsx','tests/fixtures/accounted-issuer-file-storage-worker.ts'],{cwd:process.cwd(),env:{PATH:'/usr/bin:/bin',HOME:f.directory,TMPDIR:f.directory,ISSUER_TEST_DIRECTORY:f.directory},stdio:['pipe','pipe','pipe'],shell:false});
      const timer=setTimeout(()=>{child.kill('SIGKILL');reject(Error('owned child deadline'));},5000);let output='';let stderrBytes=0;
      child.stdout.on('data',b=>{output+=b.toString();if(output.length>4096)child.kill('SIGKILL');});child.stderr.on('data',b=>{stderrBytes+=b.length;if(stderrBytes>8192)child.kill('SIGKILL');});
      child.on('error',e=>{clearTimeout(timer);reject(e);});child.on('close',code=>{clearTimeout(timer);try{resolve({code,result:JSON.parse(output)});}catch{reject(Error('child invalid bounded result'));}});
      child.stdin.end(JSON.stringify({action:'cas',directory:f.directory,ownerUid,initialVersion:f.initial.version,expectedVersion:f.initial.version,state:{value}}));
    });
    const results=await Promise.all([run(1),run(2)]);expect(results.filter(x=>x.result.status==='cas'&&x.result.won===true)).toHaveLength(1);
    const reopened=await openAccountedIssuerFileStorage(f.options);handles.push(reopened);expect([1,2]).toContain(((await reopened.storage.read(f.signal)).state as {value:number}).value);
  });
});
