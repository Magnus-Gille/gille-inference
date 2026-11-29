# Överlämning: INFER Sprint 2, ingenjörsläge (2026-11-29)

Sprint: **"Sprint 2 — Admission budgets and access scope"**, 23 nov–4 dec 2026. Arbetet pausades
2026-11-29 eftersom en annan kodagent tar över. Det här dokumentet beskriver bara kod, design och
öppna ingenjörsfrågor. **Driftläge, planerade konfigurationsändringar, grants och utrullningssteg
hör inte hemma i det här publika repot** (se `AGENTS.md`): de står i respektive `INFER`-ticket och
i det privata driftsspåret.

## 1. Läget per ticket

| Ticket | Status | Kod | Ingenjörsarbete som återstår |
| --- | --- | --- | --- |
| INFER-242 | Done | #541 | Valfritt: klientfixen i PR #540 (se 2.1). |
| INFER-528 | Done | #541 | — |
| INFER-524 | Done | #539 | Endast live-utrullning (se ticketen). |
| INFER-525 | Done | #539 | Endast live-utrullning (se INFER-524). |
| INFER-355 | In Progress | #541 | Endast deploy och verifiering (se ticketen). |
| INFER-352 | In Progress | Tillståndslös del i #541 | Lease-PR enligt ADR-008 (se 2.3), sedan skuggjämförelse och kalibrering. |
| INFER-249 | In Progress | PR #542 öppen | Codex runda 4 åtgärdas, runda 5 (se 2.2). |

Följdtickets: **INFER-531** (dubbelt SQLite-fel lämnar krediter debiterade), **INFER-532**
(attestering i globalt läge utan `/proc`; per-objekt-kvittens av `content_capture` i `ask_batch`),
**INFER-533** (fyra Low-fynd från #539). De är länkade till INFER-524/525.

## 2. Kod som pågår

### 2.1 PR #540 (INFER-242-tillägg), öppen

- Unik fix som inte finns på `main`: `m5 ask` mappar gatewayns `_meta.m5_code:"server_busy"` till
  ett retrybart `server_busy`-fel som behåller `request_id` och fördröjningen
  (`client/m5-client.mjs`, `ASK_REFUSAL_RETRYABLE`). `main` gör det fortfarande till `tool_error`
  (`tests/m5-client-diagnostics.test.ts` hävdar det gamla beteendet).
- Testerna överlappar #541 (`m5-network-doctor`, bridge-sekvensen) och bör trimmas bort.
- Sista commiten är inte omgranskad av Codex.
- Förslag: uppdatera från `main` med merge, behåll bara klientmappningen och dess tester, Codex,
  sedan merge. Alternativt stäng och skapa en liten ticket.

### 2.2 PR #542 (INFER-249), öppen

- Klientsidig `m5 review` och ADR-009. Codex runda 1–3 åtgärdade.
- **Runda 4 är inte åtgärdad** (exakt lista i INFER-249): 1×P1 icke-UTF-8-filnamn, 4×P2
  (Git ≥ 2.30, AWS/Google-lookaheads, `--inter-hunk-context=0`, isolerad env i
  partial-clone-fixturen), 1×P3 (`git grep -a`).
- Efter merge återstår ägarsteg (L1-klausul och lokal opt-in-fil) och acceptanskriterium 1.

### 2.3 INFER-352 lease-PR, inte påbörjad

- Design: ADR-008 i `docs/DECISIONS.md`: beslutsmutex över snapshot, minnesläsning och
  lease-skapande; lease-token per request; release vid bevisad cancel före dispatch,
  upstream-svar, `ready` observerat under mutexen efter leasen, eller per-anrops-deadline; i
  enforce nekas en `starting`-rad utan budget.
- Remote-grenen `claude/infer-352-leases-reference` har den gamla reservationskoden med kända
  races. Använd som referens, inte som bas.
- Skuggjämförelsen räknas först från att leases finns, eftersom samtidighet annars underskattas.

## 3. Öppna frågor som kräver ägaren

- **INFER-352:** vilken av de två föreslagna budgettabellerna i ticketen som gäller (de skiljer sig
  i reclaim-regeln).
- **INFER-352:** fönster för de levande kalibrerings- och enforce-stegen.
- **INFER-249:** installation av L1-klausulen efter merge av #542.
- **PR #540:** trimma och merga, eller stäng.
- Alla live-steg och all borttagning av grenar kräver ägarens uttryckliga bekräftelse.

## 4. Arbetsregler

- Varje PR Codex-granskas. Codex-granskning är bevis, inte tillstånd: merga bara där ägaren har gett
  tillstånd (stående eller för den PR:en).
- Inga betalda molnresurser utan ägarens beslut.
- Hemligheter, env-innehåll och driftläge committas aldrig hit.

## 5. Referenser

- Plane: INFER-352, 355, 249, 242, 524, 525, 528, 531, 532, 533 (aktuell status och
  överlämningskommentarer).
- `docs/DECISIONS.md`: ADR-007 (INFER-242), ADR-008 (INFER-352), ADR-009 (INFER-249, på #542).
- `deploy/README.md`: "Live deployment (authoritative)" innan någon utrullning.
