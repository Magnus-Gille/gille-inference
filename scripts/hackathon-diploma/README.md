# Hackathon winner's diploma (INFER-585)

Prints the Adventshackathon 2026 winner's diploma with a customer key for the M5 gateway.

The key is `guest` / `inference` with alias `hackathon-2026-vinnare`, a lifetime cap of
100 000 000 tokens, at most 2 000 000 tokens per day, 30 requests per minute, one request at a
time, and an expiry 365 days after minting. These values are fixed in `make.mjs` and the decision
is recorded in INFER-585.

Run on the owner's Mac from the repository root, with Tailscale up so `ssh m5` works:

```bash
# Example only: no key, "EXEMPEL" watermark, nothing on the M5 changes
npm run diploma -- --preview --name "Förnamn Efternamn" --project "Byggets namn"

# Mint the key and write the real diploma (refuses an existing --out file).
# Leave out --name (and --project) to get blank lines to fill in by hand.
npm run diploma -- --profile codex
```

`--profile` names the `m5` client profile whose `publicGatewayUrl` is printed as the base URL.
`--m5-host` defaults to `m5`; `--out` defaults to `~/Desktop/diplom-hackathon-2026.html`.

The key travels only from the mint command's stdout into that file (mode 0600). It is never
printed. Print the file (A4, no margins, background graphics on) and delete it afterwards. If any
step after the mint fails, the alias is revoked. If the alias already exists, nothing changes.

Revoke on the M5 through the same path as `client/m5-provision.mjs`:
`keys revoke --alias hackathon-2026-vinnare`.

After writing the file the command tries the key the way the winner will: a fresh Node process
with an empty environment apart from HOME (no Keychain helper or owner key) reads the key and base
URL back from the printed file and calls the public gateway once each for `GET /v1/models`, a
16-token chat completion and `GET /portal/me` (which must report `guest`/`inference`). Only ok/fail
lines are printed. A failed check keeps the key and the file; repeat it with
`npm run diploma -- --check ~/Desktop/diplom-hackathon-2026.html --profile codex` (`--model <id>`
picks the chat model). The key is only sent to that profile's gateway; a file whose base URL differs
is refused without any request.
