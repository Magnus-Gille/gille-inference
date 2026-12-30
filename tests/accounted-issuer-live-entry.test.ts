import {readFileSync} from "node:fs";
import {describe,expect,it} from "vitest";
import {main} from "../scripts/accounted-host-issuer-live.js";
function fixture(){
  const calls:unknown[]=[],output:string[]=[],digest="a".repeat(64),attempt="b".repeat(32),configurationDigest="c".repeat(64);
  const args=[`/etc/gille-inference-accounted/attempts/${attempt}.json`,configurationDigest,"--self-test"];
  const dependencies={platform:"linux",effectiveUid:0,entryPath:`/opt/gille-inference-accounted/releases/${digest}/accounted-host-issuer.mjs`,
    openIo:(binding:unknown)=>{calls.push(binding);return {} as any;},
    selfTest:((expected:unknown)=>{calls.push(expected);return {status:"self_test_complete",admissionPublished:false,executionAuthorized:false};}) as any,
    write:(value:string)=>{output.push(value);}};
  return {calls,output,digest,attempt,configurationDigest,args,dependencies};
}
describe("fixed issuer entry; pure wiring tests without host execution",()=>{
  it("refuses nonroot/nonLinux before invoking any helper",()=>{
    for(const delta of [{platform:"darwin"},{effectiveUid:1000}]){
      const f=fixture();expect(main(f.args,{...f.dependencies,...delta})).toBe(78);expect(f.calls).toEqual([]);
    }
  });
  it("does not start an incomplete diagnostic pipeline or arbitrary mode",()=>{
    for(const delta of [(f:ReturnType<typeof fixture>)=>f.args.slice(0,2),()=>["x","y","--publish"]]){
      const f=fixture();expect(main(delta(f),f.dependencies)).toBe(2);expect(f.calls).toEqual([]);
    }
  });
  it("binds the exact root configuration, expected digest and SAME bundle release",()=>{
    const f=fixture();expect(main(f.args,f.dependencies)).toBe(0);
    expect(f.calls).toEqual([{helperPath:`/opt/gille-inference-accounted/releases/${f.digest}/accounted-host-io.py`,
      configurationPath:f.args[0],configurationDigest:f.configurationDigest},
      {attemptId:f.attempt,issuerReleaseDigest:f.digest,configurationDigest:f.configurationDigest}]);
    expect(JSON.parse(f.output[0])).toMatchObject({admissionPublished:false,executionAuthorized:false});
  });
  it("retains unknown after a potentially completed audit write without echoing exception text",()=>{
    const f=fixture();f.dependencies.selfTest=()=>{throw new Error("PRIVATE_DIAGNOSTIC");};
    expect(main(f.args,f.dependencies)).toBe(2);expect(f.output.join("")).not.toContain("PRIVATE_DIAGNOSTIC");
    expect(JSON.parse(f.output[0])).toMatchObject({status:"unknown",admissionPublished:false,executionAuthorized:false});
  });
  it("never allows source-tree or requester-selected entry/helper paths",()=>{
    const f=fixture();f.dependencies.entryPath="/tmp/issuer.mjs";
    expect(main(f.args,f.dependencies)).toBe(2);expect(f.calls).toEqual([]);
  });
  it("preserves `this` when narrowing a stateful bridge into the self-test facade",()=>{
    const f=fixture();
    // Every method reads instance state through `this`. If main() extracted
    // the methods as unbound references, invoking them through the frozen
    // self-test facade would run with the facade as receiver and lose the
    // bridge state; arrow delegates must invoke them on the bridge itself.
    class StatefulBridge {
      #marker="stateful-bridge";
      configuration(){return {from:this.#marker};}
      context(){return {from:this.#marker};}
      initializeClock(){return {from:this.#marker};}
      clock(){return {from:this.#marker};}
      recordSelfTest(){return {from:this.#marker};}
    }
    const bridge=new StatefulBridge();
    f.dependencies.openIo=(()=>bridge) as any;
    f.dependencies.selfTest=((_expected:unknown,io:any)=>{
      expect(io.configuration()).toEqual({from:"stateful-bridge"});
      expect(io.context()).toEqual({from:"stateful-bridge"});
      expect(io.initializeClock()).toEqual({from:"stateful-bridge"});
      expect(io.clock()).toEqual({from:"stateful-bridge"});
      expect(io.recordSelfTest()).toEqual({from:"stateful-bridge"});
      return {status:"self_test_complete",admissionPublished:false,executionAuthorized:false};
    }) as any;
    expect(main(f.args,f.dependencies)).toBe(0);
  });
  it("guards the live-vs-closed build mapping: only -live builds accounted-host-issuer.mjs",()=>{
    const live=readFileSync(new URL("../scripts/accounted-host-issuer-live.ts",import.meta.url),"utf8");
    const closed=readFileSync(new URL("../scripts/accounted-host-issuer.ts",import.meta.url),"utf8");
    const docs=readFileSync(new URL("../docs/accounted-host-policy-adapter.md",import.meta.url),"utf8");
    // Live entry: sole source of the release bundle, sole --self-test branch,
    // and its facade is built with bound delegates, never unbound extraction.
    expect(live).toContain("BUILD MAPPING — LIVE BUNDLE");
    expect(live).toContain("scripts/accounted-host-issuer-live.ts");
    expect(live).toContain("accounted-host-issuer.mjs");
    expect(live).toContain("--self-test");
    expect(live).toContain("runAccountedIssuerSelfTest");
    expect(live).toContain("createAccountedHostIoBridge");
    for(const delegate of ["configuration: () => io.configuration()","context: () => io.context()",
      "initializeClock: () => io.initializeClock()","clock: () => io.clock()","recordSelfTest: () => io.recordSelfTest()"])
      expect(live).toContain(delegate);
    // Unbound extraction ends in `,`/`}`; the explanatory comment quotes it
    // with a backtick, and arrow delegates use `() =>`, so neither matches.
    expect(live).not.toMatch(/(configuration|context|initializeClock|clock|recordSelfTest):\s*io\.\1\s*[,}]/);
    // Closed entry: no host I/O, no self-test, no live-bundle wiring.
    expect(closed).toContain("BUILD MAPPING — CLOSED ENTRY");
    expect(closed).toContain("scripts/accounted-host-issuer-live.ts");
    expect(closed).not.toContain("runAccountedIssuerSelfTest");
    expect(closed).not.toContain("createAccountedHostIoBridge");
    expect(closed).not.toContain("accounted-issuer-self-test");
    expect(closed).not.toContain("accounted-host-io");
    // The header prose names `--self-test` to say it is absent; the code
    // body after the header must not implement or reference it.
    expect(closed.slice(closed.indexOf("*/") + 2)).not.toContain("--self-test");
    // Docs must state the same mapping so a release cannot silently swap them.
    expect(docs).toContain("Build mapping");
    expect(docs).toContain("`scripts/accounted-host-issuer-live.ts`");
    expect(docs).toContain("`scripts/accounted-host-issuer.ts`");
    expect(docs).toContain("`accounted-host-issuer.mjs`");
  });
  it("does not pass publishing or journal initialization operations to the startup branch",()=>{
    const f=fixture();let keys:string[]=[];
    f.dependencies.selfTest=((_expected:unknown,io:object)=>{keys=Object.keys(io);return {status:"self_test_complete",admissionPublished:false,executionAuthorized:false};}) as any;
    expect(main(f.args,f.dependencies)).toBe(0);
    expect(keys.sort()).toEqual(["configuration","context","initializeClock","clock","recordSelfTest"].sort());
    expect(keys).not.toContain("publish");expect(keys).not.toContain("initializeJournal");
  });
});
