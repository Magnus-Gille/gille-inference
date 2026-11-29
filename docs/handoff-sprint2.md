# Överlämning: INFER Sprint 2 (2026-11-29)

Sprint: **"Sprint 2 — Admission budgets and access scope"**, 23 nov–4 dec 2026
(Plane-cykel `d4494fa3-7a37-4eda-99af-8c392bc117e8`). Arbetet pausades 2026-11-29 ca 13:40 UTC
på Magnus begäran, eftersom en annan kodagent tar över. Det här dokumentet är startpunkten för den
agenten. Ticketen i Plane (`INFER-*`) är källan för detaljer. Den här filen säger var allt står och
i vilken ordning det bör göras.

**Inget har ändrats på M5:an under sprinten.** Inget har deployats, ingen gateway-env har ändrats,
ingen spegel har skapats och ingen grant har getts. Live-gatewayn kör fortfarande en release
från före sprintens PR:er. Läs den aktuella markören innan du antar något (`scripts/deploy-gateway.sh verify`).

All deploymentsstatus som inte hör hemma i ett publikt repo (exakta env-värden, PCI-adress,
kvitton) ligger i ticketkommentarerna och i det privata `grimnir-ops`-repot, inte här.

## 1. Läget per ticket

| Ticket | Status | Kod | Vad som återstår |
| --- | --- | --- | --- |
| INFER-56, 344, 517 | Done | — | — |
| INFER-242 | Done | #541 mergad | Valfritt: PR #540 (se 3.1). |
| INFER-528 | Done | #541 mergad | — |
| INFER-524 | Done | #539 mergad (`7788097`) | Live-utrullning (se 2). |
| INFER-525 | Done | #539 mergad (`7788097`) | Ingår i samma utrullning. Ominstallera m5-klienten på M5:an. |
| INFER-355 | In Progress | #541 mergad (`e223e11`) | Deploy och serving-GPU-env. Stäng efter verifierad deploy. |
| INFER-352 | In Progress | Tillståndslös del i #541 | Lease-PR (ADR-008), skuggbudgetar, ≥3 dagar skugga, gate B och C. |
| INFER-249 | In Progress | PR #542 öppen | Codex runda 4 åtgärdas, runda 5, merge, L1-klausul, acceptanskriterium 1. |

Följdtickets utanför cykeln, länkade till sina ursprung:

- **INFER-531** (Medium): dubbelt SQLite-fel lämnar krediter debiterade. Fanns före #539. Relaterad till 524.
- **INFER-532** (Low): attestering i globalt läge utan `/proc`, plus per-objekt-kvittens av
  `content_capture` i `ask_batch`. Relaterad till 524/525.
- **INFER-533** (Low): fyra Low-fynd från Codex runda 11 på #539. Relaterad till 524/525.
- **INFER-526, 527, 529, 530**: Gate D-uppföljningar till INFER-521 (Done). Inte sprintens kärna.

## 2. Rekommenderad ordning

1. **Fråga Magnus om budgettabellen för INFER-352** (se 4.1). Det är det enda beslutet som
   blockerar env-ändringen.
2. **En samlad deploy av `main`.** `main` (`7788097`) innehåller #538, #541 och #539. En deploy
   täcker alltså INFER-355, den tillståndslösa delen av INFER-352 och INFER-524/525. Kräver
   Magnus skrivna ja i tråden (Mac-säkerhetsspärren godtar inte ett kortklick).
   - Läs avsnittet "Live deployment (authoritative)" i `deploy/README.md` först.
   - Från en ren detached worktree på exakt SHA: `scripts/deploy-gateway.sh dry-run <sha>`,
     `deploy <sha>`, `verify`.
   - Deploy-env laddas på Macen med `m5 --profile codex deploy-env` (dokumenterat i
     `docs/m5-agent-client.md`, avsnittet "Deployment environment"). Skriv aldrig ut utdata.
     Två ticketkommentarer (INFER-355) säger att env saknas på Macen. Det stämmer inte längre:
     vägen hittades 2026-11-28.
3. **Env-ändringar i samma fönster**, med backup av env-filen först och omstart med hälsokontroll:
   - `HOMESERVER_GPU_SERVING_PCI_ADDRESS` (värdet står i INFER-355).
   - `HOMESERVER_HOST_MEMORY_ADMISSION=shadow`, `HOMESERVER_HOST_MEMORY_RESERVE_GIB=12` och
     `HOMESERVER_HOST_MEMORY_MODEL_BUDGETS_GIB` enligt den tabell Magnus bekräftar.
     **Aldrig `enforce`.**
   - `HOMESERVER_BLIND_CONTEXT_ROOTS` för INFER-524 (se 2.4).
4. **INFER-524/525 live-steg** (detaljer och rollback per steg i INFER-524 och i projektfilen
   `handoffs/infer-524-525-ask-files-batch.md`):
   1. Ren `git archive`-spegel av gille-inference under `/var/lib/gille-inference/blind-context/`,
      ägd av root eller gateway-kontot, inte grupp- eller världsskrivbar, utan symlänkar.
      **Aldrig live-trädet.**
   2. Roots-env och omstart (se ovan).
   3. `npm run homeserver -- keys files --alias cloud-claude --roots <spegel>` som gateway-kontot.
   4. Verifiera: `keys files --alias cloud-claude`, `list_models` visar `ask.files` aktiverat, ett
      `ask` med en fil.
   5. Ominstallera m5-klienten på M5:an, annars flaggar doctor `ask_batch`.
   6. Sanerat kvitto som kommentar i INFER-524.
5. **INFER-249:** åtgärda Codex runda 4 på #542, kör runda 5, merga (se 3.2).
6. **INFER-352 lease-PR** enligt ADR-008, ny gren från `main` (se 3.3). Skuggjämförelsen på ≥3
   dagar räknas först från att den är deployad.
7. **INFER-352 gate B och C** i fönster som Magnus godkänner (se 4.3).
8. **Stäng INFER-355** när deployn är verifierad. Stäng INFER-352 och 249 när
   acceptanskriterierna är uppfyllda.

## 3. Kod som pågår

### 3.1 PR #540 (INFER-242-tillägg), öppen

- Gren `claude/project-thread-vm4h7u`, head `18cf518`, CI grön.
- Unik fix som inte finns på `main`: `m5 ask` mappar gatewayns `_meta.m5_code:"server_busy"` till
  ett retrybart `server_busy`-fel som behåller `request_id` och fördröjningen
  (`client/m5-client.mjs`, `ASK_REFUSAL_RETRYABLE`). `main` gör det fortfarande till `tool_error`.
- Testerna överlappar #541 (`m5-network-doctor`, bridge-sekvensen). Grenen är baserad före #539 och
  tar annars bort `OPTIONAL_ASK_TOOLS` om den inte rebasas. **Merga inte som den är.**
- Codex granskade `3d24ab7`. Fyndet (incidentdetaljer i en testkommentar) är åtgärdat i `18cf518`,
  men omgranskningen kördes aldrig (Codex hade slut på krediter).
- Rekommendation: rebasea på `main`, behåll bara klientmappningen och dess tester, kör Codex,
  merga. Alternativ: stäng #540 och skapa en liten ticket.
- Den överflödiga remote-grenen `claude/infer-242-mixed-health` kan tas bort (borttagning från
  molnet gav 403).

### 3.2 PR #542 (INFER-249), öppen

- Gren `claude/project-thread-yym8s5`, head `e588ede`. Klientsidig `m5 review` och ADR-009.
- Codex runda 1–3 åtgärdade. **Runda 4 är inte åtgärdad.** Exakt lista finns i INFER-249
  (kommentaren 2026-11-29 13:20): 1×P1 icke-UTF-8-filnamn, 4×P2 (Git ≥ 2.30, AWS/Google-lookaheads,
  `--inter-hunk-context=0`, isolerad env i partial-clone-fixturen), 1×P3 (`git grep -a`).
- Efter merge: Magnus installerar L1-klausulen (förslag på formulering finns i INFER-249) och
  `~/.config/m5/review.json`. Sedan ska acceptanskriterium 1 visas genom att den ursprungliga
  vägran reproduceras med klausulen på plats.

### 3.3 INFER-352 lease-PR, inte påbörjad

- Design: ADR-008 i `docs/DECISIONS.md` (beslutsmutex över snapshot, minnesläsning och
  lease-skapande; lease-token per request; release vid bevisad cancel före dispatch, upstream-svar,
  `ready` observerat under mutexen efter leasen, eller per-anrops-deadline; i enforce nekas en
  `starting`-rad utan budget).
- Remote-grenen `claude/infer-352-leases-reference` (`eb33408`) har den gamla reservationskoden med
  kända races. Använd som referens, inte som bas.

## 4. Öppna beslut och spärrar som kräver Magnus

Ta dem en i taget, på svenska.

1. **Vilken budgettabell för INFER-352?** Två tabeller i ticketen har samma peak-värden men olika
   reclaim: 2026-11-28 20:28 UTC (reclaim = floor(0,85 × min)) och 20:34 UTC efter Fable-granskning
   (reclaim = floor(0,90 × min)). Magnus svar "Ja, kör skuggläge" kom 20:31, alltså efter den första
   och före den andra. Rekommendation: den första (0,85), som är den Magnus såg och den mer
   konservativa. Bekräfta innan något skrivs.
2. **Skrivet ja för deploy och env-ändringar på M5:an.** Ett tidigare "kör på! gör klart sprinten!"
   och ett kortklick för skuggläget finns, men Mac-sessionen kräver ett skrivet ja i tråden innan
   steg 1. Skuggläget infördes aldrig.
3. **Fönster för gate B och C (INFER-352).** Gate B: kalibrera de fem modeller som saknar data
   (flint, clef-flash, bespoke-nimble-9b, pplx-decider-v1-27b, inkling-2-mini), upprepade cykler och
   parvisa byten för de stora modellerna, sampling ≤100 ms. Gate C: validera enforce efter ≥3 dagars
   skugga med leases.
4. **L1-klausulen och `review.json` (INFER-249)** installeras av Magnus efter merge av #542.
5. **PR #540:** rebasea och merga, eller stäng (se 3.1). Inget beslut krävs om agenten följer
   rekommendationen.

## 5. Regler som gäller

- Alla PR:er Codex-granskas (Codex körs på Magnus Mac via Remote Control). En Codex-granskad PR får
  mergas utan att fråga.
- Ingen molnkostnad på 100–1000 USD.
- Delegera avgränsade deluppgifter till M5:an via `Gille_M5_connector` (`ask`), men inte medan
  gatewayn deployas eller startas om.
- Respektera GPU-leasen och admission. Rör inte M5:an medan `lean*`-containrar kör.
- Hemligheter, env-innehåll och nycklar skrivs aldrig ut och committas aldrig.
- Magnus skriver på svenska och vill ha väntande frågor en i taget.

## 6. Referenser

- Plane: INFER-352, 355, 249, 242, 524, 525, 528, 531, 532, 533.
- `docs/DECISIONS.md`: ADR-007 (INFER-242), ADR-008 (INFER-352), ADR-009 (INFER-249, på #542).
- `deploy/README.md`: "Live deployment (authoritative)".
- `src/homeserver/README.md`: `keys files` och blind-context.
- Projektmappen: `handoffs/infer-524-525-ask-files-batch.md`,
  `handoffs/sprint-2/finish-sprint-2-thread.md` och `handoffs/sprint-2/handoff-sprint2.md`
  (kopia av den här filen).
