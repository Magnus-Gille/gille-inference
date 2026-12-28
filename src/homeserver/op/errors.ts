/**
 * Named failures of the operator tool (INFER-577). Each code says what happened and what the
 * owner does next, in Swedish (the owner's language). Procedures add their own codes to the
 * shared catalog; a code that is not in the catalog is a programming error.
 */
export interface ErrorEntry {
  /** What the code means, one sentence. */
  meaning: string;
  /** What the owner does now, one sentence (may name an `npm run op` command). */
  next: string;
}

export const COMMON_ERRORS = {
  LOCKED: { meaning: "En annan op-körning pågår på den här maskinen.", next: "Vänta tills den är klar, eller avsluta den i det andra fönstret." },
  NOT_ON_M5: { meaning: "Verktyget körs inte som den förväntade användaren på M5.", next: "Logga in på M5 som magnus och kör kommandot därifrån." },
  CHECKOUT_CHANGED: { meaning: "Checkouten bytte commit mellan torrkörningen och starten; inget startades.", next: "Kör om från början (torrkörningen och godkännandet gäller en commit)." },
  CHECKOUT_DIRTY: { meaning: "Checkouten har ändringar som inte är incheckade.", next: "Kör kommandona nedan i ~/repos/gille-inference och försök igen." },
  CHECKOUT_NOT_MERGED: { meaning: "HEAD är inte en commit på origin/main.", next: "Kör kommandona nedan i ~/repos/gille-inference och försök igen." },
  CHECKOUT_FETCH_FAILED: { meaning: "Kunde inte hämta origin/main för att kontrollera HEAD.", next: "Kontrollera nätet på M5 och försök igen." },
  DEPS_MISMATCH: { meaning: "node_modules matchar inte package-lock.json.", next: "Kör kommandot nedan i ~/repos/gille-inference och försök igen." },
  SHA_CHANGED: { meaning: "Körningen påbörjades på en annan commit än den som är utcheckad nu.", next: "Checka ut samma commit igen, eller kör `abort` och börja om." },
  SUDO_DENIED: { meaning: "sudo godkändes inte.", next: "Kör kommandot igen och skriv ditt sudo-lösenord när det efterfrågas." },
  SUDO_EXPIRED: { meaning: "sudo-behörigheten gick ut mitt i körningen.", next: "Kör samma kommando igen; verktyget fortsätter där det var." },
  SYSTEMD_TOO_OLD: { meaning: "systemd är för gammal för LoadCredential= på transienta enheter.", next: "Stanna här och lämna felet till en agent (INFER-577)." },
  GATEWAY_NO_PID: { meaning: "home-gateway har MainPID=0, så gatewayen kör inte och nsenter går inte.", next: "Kontrollera home-gateway.service; kör sedan samma kommando igen." },
  KEY_MINT_FAILED: { meaning: "Den kortlivade nyckeln kunde inte präglas i gatewayens namnrymd.", next: "Kör samma kommando igen. Upprepas felet: kör `abort` och lämna kvittot till en agent. En gateway äldre än PR 799 kan inte prägla maintenance-nycklar." },
  KEY_MINT_CHDIR: { meaning: "Präglingen kunde inte byta till gatewayens katalog (CHDIR).", next: "Kontrollera att /home/magnus/home-server-eval finns; kör `abort` och lämna kvittot till en agent." },
  KEY_OUTPUT_INVALID: { meaning: "Präglingen gav inte exakt en nyckel; den nya nyckeln återkallades.", next: "Kör samma kommando igen. Upprepas felet: lämna kvittot till en agent." },
  KEY_FILE_MISSING: { meaning: "Nyckelfilen i /run/m5-op saknas (till exempel efter en omstart).", next: "Kör `run` igen; verktyget återkallar den gamla nyckeln och präglar en ny." },
  KEY_AGENT_SCOPE: { meaning: "Nyckeln når inte underhållsrutterna; gatewayen svarade 403.", next: "Kör `abort`. Lämna kvittot till en agent; verktyget ska alltid prägla maintenance." },
  KEY_REJECTED: { meaning: "Gatewayen godtog inte nyckeln (401).", next: "Kör `run` igen; verktyget präglar en ny nyckel." },
  KEY_REVOKE_FAILED: { meaning: "Minst en op-nyckel kunde inte bekräftas återkallad.", next: "Kör `abort` igen. Nyckelns livslängd är en backstop, men lämna kvittot till en agent." },
  KEY_INVENTORY_FAILED: { meaning: "Kunde inte läsa nyckelinventariet i gatewayens namnrymd.", next: "Kör samma kommando igen. Upprepas felet: lämna kvittot till en agent." },
  WINDOW_ACTIVE: { meaning: "Ett underhållsfönster är redan aktivt på gatewayen.", next: "Vänta tills det är släppt (`status`), eller kör `abort` om det är vår egen körning." },
  DRY_RUN_FAILED: { meaning: "Torrkörningen i enhetens miljö misslyckades eller visade problem.", next: "Läs punkterna ovan, åtgärda och kör `run` igen. Inget startades." },
  CONFIRM_REQUIRED: { meaning: "Starten kräver att du skriver bekräftelseordet i en terminal.", next: "Kör `run` igen i en interaktiv terminal och skriv ordet när det efterfrågas." },
  AGENT_START_NOT_ALLOWED: { meaning: "Den här uppgiften kan bara startas med det skrivna bekräftelseordet.", next: "Kör `run` utan --approved-by-chat i en interaktiv terminal." },
  APPROVAL_EXPIRED: { meaning: "Ägarens ja gäller inte längre, eller körningen skulle hålla M5:an efter den godkända sluttiden; inget startades.", next: "Be ägaren om ett nytt ja med en ny sluttid." },
  APPROVAL_USED: { meaning: "Det här godkännandet i chatten har redan startat en körning; ett ja gäller en körning.", next: "Be ägaren om ett nytt ja för en ny körning." },
  APPROVAL_MISMATCH: { meaning: "Det som skulle startas är inte exakt det som godkändes i chatten; inget startades.", next: "Visa ägaren de nya värdena och be om ett nytt ja, eller kör `abort` för att städa." },
  NOT_CONFIRMED: { meaning: "Du skrev inte bekräftelseordet; inget startades.", next: "Kör `run` igen när du vill starta, eller `abort` för att städa." },
  UNIT_EXISTS: { meaning: "Körningens enhet finns redan eller har startats; den startas aldrig två gånger.", next: "Använd `status`, `stop`, `finish` eller `abort`." },
  UNIT_START_FAILED: { meaning: "Enheten startade inte.", next: "Kör `status` och sedan `abort`. Lämna kvittot till en agent." },
  UNIT_STILL_RUNNING: { meaning: "Enheten kör fortfarande.", next: "Vänta och kör `finish` igen, eller `stop` för att avbryta snällt." },
  STOP_TIMEOUT_TOO_SHORT: { meaning: "Enhetens TimeoutStopSec räcker inte för en säker återställning.", next: "Stoppa inte; lämna kvittot till en agent." },
  NO_RUN: { meaning: "Det finns ingen pågående körning för uppgiften.", next: "Starta med `plan` och sedan `run`." },
  FINISH_NOT_VERIFIED: { meaning: "Avslutet kunde inte verifieras; nyckeln behålls tills vidare.", next: "Läs punkterna ovan. Kör `abort` om du vill städa; livslängden är backstop." },
  UNKNOWN_PROCEDURE: { meaning: "Ingen sådan uppgift finns.", next: "Kör `npm run op -- list`." },
  KEY_EXPIRING: { meaning: "Nyckeln hann få för kort livslängd kvar innan starten bekräftades.", next: "Kör `run` igen; verktyget präglar en ny nyckel och frågar igen." },
  INTERNAL: { meaning: "Ett oväntat fel i verktyget; inget mer gjordes efter det.", next: "Kör `status`. Lämna kvittot (~/m5-op/runs/<körning>/receipt.md) till en agent." },
  USAGE: { meaning: "Fel användning.", next: "Kör `npm run op -- help`." },
} as const satisfies Record<string, ErrorEntry>;

export class OpError extends Error {
  constructor(
    public readonly code: string,
    /** Extra lines for the owner; must already be safe (built from fixed text and safe values). */
    public readonly details: readonly string[] = [],
  ) {
    super(code);
    this.name = "OpError";
  }
}

export function describeError(catalog: Readonly<Record<string, ErrorEntry>>, error: OpError): string[] {
  const entry = catalog[error.code];
  if (entry === undefined) return [`FEL ${error.code}`, ...error.details];
  return [`FEL ${error.code}: ${entry.meaning}`, ...error.details.map((d) => `  ${d}`), `Gör så här: ${entry.next}`];
}
