/** Physical, host-global reservation primitive. An intent is NOT allocation,
 * native activation, cleanup, owner authority or permission to execute.
 * No initialization, expiry release, recovery, CLI or default loader is supplied.
 *
 * Directory pinning and the Node.js `openat(2)` limitation: Node exposes no
 * directory-relative `openat`, so the backend opens child files by lexical
 * path and this layer cannot open through its held directory FD. The pin is
 * therefore a held directory FD plus `lstat` re-checks of the named path
 * (`assertPin`, before and after every backend operation), bound at open to
 * the storage backend's own held-root identity (`directoryIdentity`). That
 * detects a *persistent* directory replacement/swap — a different inode at
 * the same path fails closed — but it does not make the check-then-open
 * sequence atomic: a concurrent symlink/rename race between a check and a
 * path-based open is not prevented, and the pin relies on the
 * trusted-ancestor assumption (the backend pins every ancestor component
 * and checks owner/mode). The same limitation applies in
 * `accounted-issuer-file-storage.ts`.
 */
import {createHash} from "node:crypto";
import {z} from "zod";
import * as fs from "node:fs/promises";
import {constants} from "node:fs";
import {ACCOUNTED_DESCRIPTOR,AccountedIssuerStorageError,canonicalNative} from "./accounted-host-issuer.js";
import {encodeInitialAccountedIssuerFileRecord,openAccountedIssuerFileStorage} from "./accounted-issuer-file-storage.js";
import {AccountedNativeV3Error,parseAccountedRunBindingV1} from "./accounted-native-envelope-v3.js";

const hex=z.string().regex(/^[0-9a-f]{64}$(?![\s\S])/);
const uuid=z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$(?![\s\S])/);
const NS_PATTERN=/^(0|[1-9][0-9]{0,18})$(?![\s\S])/;
const ns=z.string().regex(NS_PATTERN).refine(value=>NS_PATTERN.test(value)&&BigInt(value)<2n**63n);
const limits=z.object({chargedMemoryMaxBytes:z.number().int().min(16777216).max(536870912),
  swapMaxBytes:z.literal(0),cpuQuotaMicros:z.number().int().min(1).max(10000),cpuPeriodMicros:z.literal(100000),
  tasksMax:z.number().int().min(4).max(64),addressSpaceLimitBytes:z.number().int().positive().safe(),digest:hex}).strict();
const intentSchema=z.object({version:z.literal(1),host_boot_id:uuid,mandate_id:uuid,
  native_attempt_id:z.string().regex(/^[0-9a-f]{32}$(?![\s\S])/),request_id:uuid,policy_attempt_id:uuid,
  lease_id:hex,owner_authorization_digest:hex,owner_allocation:limits,
  brokkr_source_revision:z.string().regex(/^[0-9a-f]{40}$(?![\s\S])/),brokkr_config_digest:hex,
  brokkr_release_digest:hex,descriptor_digest:z.literal(ACCOUNTED_DESCRIPTOR),issuer_release_digest:hex,
  producer_release_digest:hex,producer_config_digest:hex,
  allocated_from_boottime_ns:ns,allocated_until_boottime_ns:ns}).strict();
type Intent=z.infer<typeof intentSchema>;
const reservationSchema=z.object({intent:intentSchema,intentDigest:hex}).strict();
const stateSchema=z.object({schemaVersion:z.literal(1),kind:z.literal("accounted-allocation-intent-ledger"),
  hostBootId:uuid,reservation:reservationSchema.nullable()}).strict();
type State=z.infer<typeof stateSchema>;
export const ACCOUNTED_ALLOCATION_LEDGER_V3_DIRECTORY="/var/lib/gille-inference-accounted/allocations";
export class AccountedAllocationIntentError extends Error {
  constructor(readonly code:string,readonly outcome:"refused"|"unknown",readonly attemptConsumed:boolean,cause?:unknown){
    super(code,{cause});this.name="AccountedAllocationIntentError";
  }
}
function need(value:unknown,code:string):asserts value{
  if(!value)throw new AccountedAllocationIntentError(code,"refused",false);
}
const digest=(domain:string,value:unknown)=>createHash("sha256").update(domain+"\n").update(canonicalNative(value)).digest("hex");
function snapshot(value:unknown):unknown{
  const raw=canonicalNative(value);need(Buffer.byteLength(raw)<=16384,"intent_bound");
  const parsed:unknown=JSON.parse(raw);need(canonicalNative(parsed)===raw,"intent_not_lossless");return parsed;
}
function validateIntent(value:unknown):Intent{
  const intent=intentSchema.parse(snapshot(value));
  const from=BigInt(intent.allocated_from_boottime_ns),until=BigInt(intent.allocated_until_boottime_ns);
  const duration=(until-from+999999999n)/1000000000n;
  need(until>from && duration>=30n && duration<=90n,"intent_lease_interval");
  const {digest:allocationDigest,...body}=intent.owner_allocation;
  // Same unchanged R4 domain; these six fields contain only safe integers.
  need(allocationDigest===digest("gille-inference/accounted/owner-allocation/v1",body),"intent_allocation_digest");
  return intent;
}
export function digestAccountedAllocationIntentV3(value:unknown):string{
  return digest("gille-inference/accounted/allocation-intent/v1",validateIntent(value));
}
function validateState(value:unknown,hostBootId:string):State{
  const state=stateSchema.parse(value);need(state.hostBootId===hostBootId,"ledger_boot_binding");
  if(state.reservation){
    const intent=validateIntent(state.reservation.intent);
    need(intent.host_boot_id===state.hostBootId
      && state.reservation.intentDigest===digestAccountedAllocationIntentV3(intent),"ledger_intent_binding");
  }
  return state;
}

/** Verified binding between a run binding and an allocation-intent ledger receipt. */
export interface AccountedLeaseReceiptBindingV3 {
  leaseId:string;ledgerRevision:string;intentDigest:string;hostBootId:string;
  physicalEvidenceVerified:false;executionAuthorized:false;
}
function receiptFail(code:string):never { throw new AccountedNativeV3Error(code); }
function isRecord(value:unknown):value is Record<string,unknown> {
  return value!==null && typeof value==="object" && !Array.isArray(value);
}
function hexField(value:unknown,missingCode:string,invalidCode:string):string {
  if(value===undefined||value===null)receiptFail(missingCode);
  if(typeof value!=="string"||!/^[0-9a-f]{64}$/.test(value))receiptFail(invalidCode);
  return value;
}
function uuidField(value:unknown,missingCode:string,invalidCode:string):string {
  if(value===undefined||value===null)receiptFail(missingCode);
  if(typeof value!=="string"||!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value))receiptFail(invalidCode);
  return value;
}
/**
 * Fail-closed binding between a run's `lease_id`/`ledger_revision` and an
 * allocation-intent ledger receipt. This is the only place that check exists:
 * `parseAccountedRunBindingV1`, `validateAccountedLeaseV3` and the cgroup
 * channel validate the binding's shape and windows, but none of them knows
 * which ledger reservation (if any) the binding claims.
 *
 * The receipt must carry the reservation itself (the shape returned by
 * `ledger.read()`, or a `reserve()` receipt merged with its reservation):
 * a bare `reserve()` receipt proves only that *some* intent was persisted,
 * not that it is this run's intent, so it is refused. The intent digest is
 * recomputed from the reservation's intent, so a forged or swapped receipt
 * whose digest was not computed over its own intent is refused even when
 * every other field is internally consistent. When a receipt-level field
 * (`ledgerRevision`/`ledger_revision`, `hostBootId`/`host_boot_id`,
 * `intentDigest`/`intent_digest`, `lease_id`) is present it must agree with
 * the reservation; when it is absent the reservation is authoritative.
 * Every mismatch, missing field, or malformed value throws
 * `AccountedNativeV3Error` with a `lease_receipt_*` code; this function
 * never returns a partial or best-effort result.
 */
export function verifyAccountedAllocationIntentReceiptV3(binding:unknown,receipt:unknown):AccountedLeaseReceiptBindingV3 {
  let run;
  try {
    run=parseAccountedRunBindingV1(typeof binding==="string"?binding:canonicalNative(binding));
  } catch {
    receiptFail("lease_receipt_binding_invalid");
  }
  let parsedReceipt:unknown;
  try { parsedReceipt=snapshot(receipt); } catch { receiptFail("lease_receipt_invalid"); }
  if(!isRecord(parsedReceipt))receiptFail("lease_receipt_invalid");
  // A reserve() receipt that is not a successful reservation binds nothing.
  if("status" in parsedReceipt && parsedReceipt.status!=="reserved")receiptFail("lease_receipt_not_reserved");
  if("reason" in parsedReceipt && parsedReceipt.reason!=="intent_persisted")receiptFail("lease_receipt_not_reserved");
  if("attemptConsumed" in parsedReceipt && parsedReceipt.attemptConsumed!==true)receiptFail("lease_receipt_attempt_not_consumed");
  if("actualAllocationVerified" in parsedReceipt && parsedReceipt.actualAllocationVerified!==false)receiptFail("lease_receipt_authority_claim");
  if("executionAuthorized" in parsedReceipt && parsedReceipt.executionAuthorized!==false)receiptFail("lease_receipt_authority_claim");
  if(!isRecord(parsedReceipt.reservation))receiptFail("lease_receipt_reservation_missing");
  const reservation=parsedReceipt.reservation;
  if(!isRecord(reservation.intent))receiptFail("lease_receipt_reservation_intent_missing");
  let intent:Intent;
  try { intent=validateIntent(reservation.intent); } catch { receiptFail("lease_receipt_intent_invalid"); }
  const intentDigestCandidates=[reservation.intentDigest,parsedReceipt.intentDigest,parsedReceipt.intent_digest]
    .filter(value=>value!==undefined&&value!==null);
  if(intentDigestCandidates.length===0)receiptFail("lease_receipt_intent_digest_missing");
  const intentDigest=hexField(intentDigestCandidates[0],"lease_receipt_intent_digest_missing","lease_receipt_intent_digest_invalid");
  if(intentDigestCandidates.some(value=>value!==intentDigest))receiptFail("lease_receipt_intent_digest_mismatch");
  if(intentDigest!==digestAccountedAllocationIntentV3(intent))receiptFail("lease_receipt_intent_digest_mismatch");
  const ledgerRevision=hexField(parsedReceipt.ledgerRevision??parsedReceipt.ledger_revision,
    "lease_receipt_ledger_revision_missing","lease_receipt_ledger_revision_invalid");
  if(ledgerRevision!==run.ledger_revision)receiptFail("lease_receipt_ledger_revision_mismatch");
  const receiptHostBootId=parsedReceipt.hostBootId??parsedReceipt.host_boot_id;
  if(receiptHostBootId!==undefined&&receiptHostBootId!==null) {
    const hostBootId=uuidField(receiptHostBootId,"lease_receipt_host_boot_id_missing","lease_receipt_host_boot_id_invalid");
    if(hostBootId!==intent.host_boot_id)receiptFail("lease_receipt_host_boot_id_mismatch");
  }
  if(intent.host_boot_id!==run.boot_id)receiptFail("lease_receipt_host_boot_id_mismatch");
  for(const leaseCandidate of [parsedReceipt.lease_id,reservation.lease_id]) {
    if(leaseCandidate!==undefined&&leaseCandidate!==null) {
      hexField(leaseCandidate,"lease_receipt_lease_id_missing","lease_receipt_lease_id_invalid");
      if(leaseCandidate!==intent.lease_id)receiptFail("lease_receipt_lease_id_mismatch");
    }
  }
  if(intent.lease_id!==run.lease_id)receiptFail("lease_receipt_lease_id_mismatch");
  // The remaining binding fields must describe the same reservation, not
  // merely a lease with the same id: a swapped intent with a recomputed
  // digest still fails here if it belongs to another mandate/attempt/window.
  if(run.mandate_id!==intent.mandate_id||run.native_attempt_id!==intent.native_attempt_id
    ||run.request_id!==intent.request_id||run.policy_attempt_id!==intent.policy_attempt_id
    ||run.brokkr_source_revision!==intent.brokkr_source_revision
    ||run.brokkr_config_digest!==intent.brokkr_config_digest
    ||run.brokkr_release_digest!==intent.brokkr_release_digest
    ||run.descriptor_digest!==intent.descriptor_digest
    ||run.issuer_release_digest!==intent.issuer_release_digest
    ||run.producer_release_digest!==intent.producer_release_digest
    ||run.producer_config_digest!==intent.producer_config_digest
    ||run.allocated_from_boottime_ns!==BigInt(intent.allocated_from_boottime_ns)
    ||run.allocated_until_boottime_ns!==BigInt(intent.allocated_until_boottime_ns)) {
    receiptFail("lease_receipt_binding_mismatch");
  }
  return Object.freeze({leaseId:run.lease_id,ledgerRevision:run.ledger_revision,intentDigest,
    hostBootId:run.boot_id,physicalEvidenceVerified:false as const,executionAuthorized:false as const});
}

/** Pure initial bytes only. Installation must create and authenticate them
 * separately; opening an absent or quarantined ledger never initializes it.
 */
export function planAccountedAllocationLedgerV3Bootstrap(hostBootId:string){
  const state:State={schemaVersion:1,kind:"accounted-allocation-intent-ledger",hostBootId:uuid.parse(hostBootId),reservation:null};
  return {...encodeInitialAccountedIssuerFileRecord(state),state};
}
export interface AccountedAllocationIntentOptions{
  /** Trusted static owner configuration; never deserialized requester options.
   * The future production loader must use one fixed HOST-GLOBAL root directory.
   */
  directory:string;ownerUid:number;initialVersion:string;acceptedIntent:unknown;
  /** Actual shared directory identity from the accepted host installation
   * receipt, not a per-mandate self-observation or requester declaration.
   * Mandatory for root; non-root filesystem tests may also exercise this pin.
   * When supplied, the held pin and the backend's own held-root identity
   * must both equal it at open; without it, the pin is still bound to the
   * backend's held-root identity, so a persistent replacement is detected
   * even though no external identity was supplied.
   */
  directoryIdentity?:{device:string;inode:string};
}
export interface AccountedAllocationIntentReceipt{
  status:"reserved"|"refused";reason:string;intentDigest:string;ledgerRevision:string;
  /** False only for `transition_in_progress`: another writer moved the ledger and this call wrote nothing. */
  attemptConsumed:boolean;actualAllocationVerified:false;executionAuthorized:false;
}

export async function openAccountedAllocationIntentLedgerV3(options:Readonly<AccountedAllocationIntentOptions>){
  const {directory,ownerUid,initialVersion}=options;
  // An elevated caller cannot create per-mandate ledger islands. Own-UID
  // filesystem tests have no root authority; the backend also checks real EUID.
  if(ownerUid===0)need(directory===ACCOUNTED_ALLOCATION_LEDGER_V3_DIRECTORY,"ledger_global_directory");
  const identity=options.directoryIdentity===undefined?null:
    z.object({device:ns,inode:ns.refine(value=>NS_PATTERN.test(value)&&BigInt(value)>0n)}).strict().parse(snapshot(options.directoryIdentity));
  if(ownerUid===0)need(identity!==null,"ledger_directory_pin_required");
  // Retain only canonical immutable bytes, never caller-owned nested objects.
  const accepted=validateIntent(options.acceptedIntent),pin=canonicalNative(accepted);
  const intentDigest=digestAccountedAllocationIntentV3(accepted),hostBootId=accepted.host_boot_id;
  let directoryPin:Awaited<ReturnType<typeof fs.open>>|undefined;
  let opened:Awaited<ReturnType<typeof openAccountedIssuerFileStorage>>|undefined;
  async function assertPin(signal:AbortSignal){
    signal.throwIfAborted();need(directoryPin!==undefined,"ledger_directory_identity");
    const [held,named]=await Promise.all([directoryPin.stat({bigint:true}),fs.lstat(directory,{bigint:true})]);
    signal.throwIfAborted();
    // The held FD and the named path must be the same directory on every
    // identifying field (dev+ino+uid+mode). A persistent replacement at the
    // same path changes the named inode and fails here, even when no
    // external `directoryIdentity` was supplied. When one was supplied,
    // both samples must also equal it.
    need(held.isDirectory() && named.isDirectory() && held.uid===BigInt(ownerUid) && named.uid===BigInt(ownerUid)
      && (held.mode&0o7777n)===0o700n && (named.mode&0o7777n)===0o700n
      && held.dev===named.dev && held.ino===named.ino,"ledger_directory_identity");
    if(identity!==null)need(held.dev===BigInt(identity.device) && held.ino===BigInt(identity.inode),"ledger_directory_identity");
  }
  try{
    // Pin first, then require the backend to hold the same inode. Opening
    // the pin after the backend would let a swap between the two opens bind
    // this layer to one directory and the backend to another; the
    // re-check and the `directoryIdentity` cross-check below refuse that.
    // Node has no `openat(2)`, so this binds the two held FDs to each
    // other at open and re-verifies the named path around every operation
    // — it does not make a later path-based open atomic (see header).
    directoryPin=await fs.open(directory,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
    await assertPin(new AbortController().signal);
    opened=await openAccountedIssuerFileStorage({directory,ownerUid,initialVersion});
    await assertPin(new AbortController().signal);
    const held=await directoryPin.stat({bigint:true});
    need(opened.directoryIdentity.device===held.dev.toString()
      && opened.directoryIdentity.inode===held.ino.toString(),"ledger_directory_identity");
  }catch(error){
    try{await directoryPin?.close();}finally{await opened?.close();}
    throw error;
  }
  if(opened===undefined)throw new AccountedAllocationIntentError("ledger_directory_identity","refused",false);
  const backend=opened;
  let closed=false,closeRequested=false,active=0;
  let closing:Promise<void>|undefined,drained:(()=>void)|undefined;
  async function operation<T>(action:()=>Promise<T>):Promise<T>{
    need(!closed&&!closeRequested,"ledger_closed");active++;
    try{return await action();}
    finally{active--;if(active===0){const resolve=drained;drained=undefined;resolve?.();}}
  }
  async function current(signal:AbortSignal){
    need(!closed,"ledger_closed");
    // Re-verify the pin on both sides of the backend operation: the
    // backend's own `assertRoot` runs inside `storage.read`, so a
    // persistent replacement is caught by either pin. A concurrent swap
    // between these checks and the backend's path-based open is the
    // trusted-ancestor race documented in the header, not a pinned open.
    await assertPin(signal);
    const view=await backend.storage.read(signal);
    await assertPin(signal);
    return {version:view.version,state:validateState(view.state,hostBootId)};
  }
  return Object.freeze({
    async read(signal:AbortSignal){
      return operation(async()=>{
      const view=await current(signal);
      // A fresh detached snapshot; no mutable alias to accepted configuration.
      return {ledgerRevision:view.version,hostBootId,reservation:view.state.reservation,
        actualAllocationVerified:false as const,executionAuthorized:false as const};
      });
    },
    async reserve(signal:AbortSignal):Promise<AccountedAllocationIntentReceipt>{
      signal.throwIfAborted(); // An already cancelled call performs no write.
      return operation(async()=>{
      let phase:"before"|"cas"|"after"="before";
      try{
        const view=await current(signal);
        const receipt=(status:"reserved"|"refused",reason:string,version:string,attemptConsumed=true):AccountedAllocationIntentReceipt=>
          ({status,reason,intentDigest,ledgerRevision:version,attemptConsumed,actualAllocationVerified:false,executionAuthorized:false});
        if(view.state.reservation!==null)return receipt("refused","global_reservation_exists",view.version);
        const intent=validateIntent(JSON.parse(pin));
        const next:State={...view.state,reservation:{intent,intentDigest}};
        // Checking the WHOLE host-global state and acquiring it are one CAS.
        // Never scan independent lease files and then O_EXCL only one lease ID.
        phase="cas";
        const changed=await backend.storage.compareAndSwap(view.version,next,signal);
        phase="after";
        if(!changed)return receipt("refused","transition_in_progress",view.version,false);
        const observed=await current(signal);
        need(observed.state.reservation?.intentDigest===intentDigest
          && canonicalNative(observed.state.reservation.intent)===pin,"reservation_readback");
        return receipt("reserved","intent_persisted",observed.version);
      }catch(error){
        // `journalUnchanged` speaks only for the call that failed. After the CAS
        // that call is the readback, and the reservation is already persisted.
        if(phase==="before" || phase==="cas" && error instanceof AccountedIssuerStorageError && error.journalUnchanged){
          const busy=error instanceof AccountedIssuerStorageError && error.code==="transition_in_progress";
          throw new AccountedAllocationIntentError(busy?"transition_in_progress":"reservation_not_attempted","refused",false,error);
        }
        // Preserve the actual cause internally, while exposing a bounded public
        // code. Files/locks survive uncertainty; never retry, release or reset.
        throw new AccountedAllocationIntentError("reservation_unresolved","unknown",true,error);
      }
      });
    },
    async close(){
      if(closed)return;
      closeRequested=true;
      if(closing)return closing;
      closing=(async()=>{
        // Keep BOTH pins alive while a read/CAS is in flight. Closing forbids
        // new work but never interrupts an atomic transition or loses cleanup.
        if(active>0)await new Promise<void>(resolve=>{drained=resolve;});
        await backend.close();await directoryPin?.close();closed=true;
      })();
      try{await closing;}catch(error){closing=undefined;throw error;}
    },
  });
}
