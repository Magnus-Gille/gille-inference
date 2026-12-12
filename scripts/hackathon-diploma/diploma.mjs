/**
 * Winner's diploma for Adventshackathon 2026 (INFER-585): a single self-contained A4 HTML page in
 * the hackathon's visual language (paper/ink/red, Helvetica Neue + monospace, the decision tree
 * that decided to be a Christmas tree, the ✳ star and the rotated date stamp).
 *
 * Pure: no I/O. Every caller-supplied string is validated and HTML-escaped. The credential is only
 * ever placed in the returned string; callers decide where (if anywhere) it is written.
 */
import { qrSvg } from "./qr.mjs";

export const PREVIEW_KEY = "hs_guest_EXEMPEL-inte-en-riktig-nyckel-00000000000000";

const ESCAPES = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
export function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (c) => ESCAPES[c]);
}

function cleanText(value, field, max, { optional = false } = {}) {
  if (value === undefined || value === null || value === "") {
    if (optional) return "";
    throw new Error(`${field} saknas`);
  }
  if (typeof value !== "string") throw new Error(`${field} måste vara text`);
  const text = value.normalize("NFC").trim();
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(text)) throw new Error(`${field} innehåller kontrolltecken`);
  if (text.length === 0 && !optional) throw new Error(`${field} saknas`);
  if ([...text].length > max) throw new Error(`${field} får vara högst ${max} tecken`);
  return text;
}

const KEY_SHAPE = /^hs_guest_[A-Za-z0-9_-]{20,}$/;

/** Swedish thousands grouping with thin no-break spaces: 100000000 → "100 000 000". */
export function groupDigits(n) {
  return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, " ");
}

const SV_MONTHS = ["januari", "februari", "mars", "april", "maj", "juni", "juli", "augusti", "september", "oktober", "november", "december"];
export function svDate(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) throw new Error("ogiltigt datum");
  return `${d.getUTCDate()} ${SV_MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}

/**
 * @param {object} o
 * @param {string} [o.name]     winner's name; omitted → a blank line to write it by hand
 * @param {string} [o.project]   name of the winning build; omitted with the name → a blank line too
 * @param {string} [o.motivation] one-line citation
 * @param {string} o.key         the guest credential, or PREVIEW_KEY with preview:true
 * @param {string} o.gatewayUrl  public https base URL of the gateway (no trailing slash needed)
 * @param {string} o.expiresAt   ISO expiry of the key
 * @param {number} o.credits     lifetime token cap
 * @param {number} o.daily       daily token cap
 * @param {boolean} [o.preview]  render the clearly marked example instead of a real key
 */
export function renderDiploma(o) {
  const name = cleanText(o.name, "namn", 60, { optional: true });
  const project = cleanText(o.project, "bygge", 60, { optional: true });
  const motivation = cleanText(o.motivation, "motivering", 220, { optional: true });
  const preview = o.preview === true;
  if (preview ? o.key !== PREVIEW_KEY : o.key === PREVIEW_KEY || !KEY_SHAPE.test(o.key ?? "")) {
    throw new Error("nyckeln har fel form (förväntade en guest-nyckel)");
  }
  let gateway;
  try {
    gateway = new URL(o.gatewayUrl);
  } catch {
    throw new Error("ogiltig gateway-URL");
  }
  if (gateway.protocol !== "https:" || gateway.username || gateway.password || gateway.search || gateway.hash) {
    throw new Error("gateway-URL:en måste vara en ren https-adress");
  }
  const base = gateway.href.replace(/\/+$/, "");
  if (!Number.isSafeInteger(o.credits) || o.credits <= 0) throw new Error("ogiltig kvot");
  if (!Number.isSafeInteger(o.daily) || o.daily <= 0) throw new Error("ogiltigt dygnstak");
  const expires = svDate(o.expiresAt);
  const millions = o.credits % 1_000_000 === 0 ? `${groupDigits(o.credits / 1_000_000)} miljoner` : groupDigits(o.credits);

  const qr = qrSvg(o.key, { color: "#29271f", quiet: 4, label: "QR-kod med API-nyckeln" });
  const e = escapeHtml;

  return `<!DOCTYPE html>
<html lang="sv">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<meta name="referrer" content="no-referrer">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:">
<title>Diplom · Adventshackathon 2026${preview ? " · EXEMPEL" : ""}</title>
<style>
  :root { --paper:#f4f0e6; --ink:#29271f; --red:#b72e24; --muted:#6e685d; --line:#ccc5b7; --mono:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace; }
  @page { size:A4 portrait; margin:0; }
  *,*::before,*::after { box-sizing:border-box; }
  html,body { margin:0; background:#d9d3c5; }
  body { color:var(--ink); font-family:"Helvetica Neue",Helvetica,Arial,sans-serif; -webkit-font-smoothing:antialiased; -webkit-print-color-adjust:exact; print-color-adjust:exact; }
  .sheet { position:relative; width:210mm; height:297mm; margin:12mm auto; background:var(--paper); padding:11mm 13mm 9mm; overflow:hidden; box-shadow:0 2mm 8mm rgba(41,39,31,.18); display:flex; flex-direction:column; }
  .sheet::before { content:""; position:absolute; inset:5.5mm; border:.3mm solid var(--ink); pointer-events:none; }
  .sheet::after { content:""; position:absolute; inset:6.6mm; border:.15mm solid var(--line); pointer-events:none; }
  .sheet > * { flex-shrink:0; }
  .mono { font-family:var(--mono); }
  .eyebrow { font:600 7.4pt/1.5 var(--mono); letter-spacing:.17em; text-transform:uppercase; }
  .red { color:var(--red); }

  .topline { display:flex; justify-content:space-between; align-items:center; padding:2.5mm 3mm 3.5mm; border-bottom:.3mm solid var(--ink); }
  .brand { display:flex; align-items:center; gap:3mm; font-size:10.5pt; font-weight:750; letter-spacing:-.02em; }
  .brand-star { color:var(--red); font-size:22pt; line-height:1; }
  .brand small { display:block; margin-top:.8mm; font-size:6.4pt; font-weight:500; letter-spacing:.14em; text-transform:uppercase; }
  .serial { text-align:right; color:var(--muted); font:7pt/1.6 var(--mono); letter-spacing:.12em; text-transform:uppercase; }
  .serial strong { color:var(--red); font-weight:600; }

  .hero { display:grid; grid-template-columns:1.12fr 1fr; gap:2mm; padding:7mm 3mm 4mm; align-items:center; }
  .kicker { display:flex; align-items:center; gap:3mm; margin:0 0 6mm; }
  .kicker::before { content:""; width:7mm; height:.3mm; background:var(--red); }
  h1 { margin:0 0 6mm; font-size:40pt; line-height:.97; letter-spacing:-.075em; font-weight:750; }
  h1 span { display:block; color:var(--red); }
  .awarded { margin:0 0 1.8mm; color:var(--muted); }
  .name { margin:0; font-size:26pt; line-height:1.05; letter-spacing:-.045em; font-weight:650; overflow-wrap:anywhere; }
  .write-line { display:block; height:13mm; border-bottom:.35mm solid var(--ink); margin:0; }
  .write-hint { display:block; margin-top:1.2mm; color:var(--muted); font:5.8pt var(--mono); letter-spacing:.1em; text-transform:uppercase; }
  .project-line { display:flex; align-items:flex-end; gap:2.5mm; margin:4.5mm 0 0; font-size:11pt; }
  .project-line i { flex:1; height:7mm; border-bottom:.25mm solid var(--ink); }
  .project { margin:3mm 0 0; font-size:11pt; line-height:1.45; }
  .project em { font-style:normal; color:var(--red); font-weight:600; }
  .motivation { margin:3mm 0 0; max-width:82mm; color:var(--muted); font-size:8.6pt; line-height:1.7; }
  .poster { position:relative; }
  .poster svg { display:block; width:100%; overflow:visible; }
  .stamp { position:absolute; top:-3mm; right:0; width:23mm; height:23mm; border:.3mm solid var(--red); border-radius:50%; display:flex; flex-direction:column; align-items:center; justify-content:center; transform:rotate(10deg); color:var(--red); background:var(--paper); }
  .stamp strong { font-size:15pt; font-weight:600; letter-spacing:-.06em; line-height:1.1; }
  .stamp span { font:5.4pt var(--mono); letter-spacing:.08em; text-transform:uppercase; }
  .caption { display:flex; justify-content:space-between; gap:4mm; margin-top:-1mm; padding:0 3mm; color:var(--muted); font:5.8pt/1.6 var(--mono); letter-spacing:.08em; text-transform:uppercase; }

  .strip { display:grid; grid-template-columns:1fr 1fr 1.5fr auto; gap:5mm; align-items:center; margin:0 3mm; padding:3.6mm 0; border-block:.3mm solid var(--ink); }
  .strip span { display:block; margin-bottom:1.3mm; color:var(--muted); font:6.2pt var(--mono); letter-spacing:.1em; text-transform:uppercase; }
  .strip strong { font-size:9.2pt; font-weight:550; }
  .strip-star { color:var(--red); font-size:22pt; font-weight:300; line-height:1; }

  .prize { position:relative; margin:5mm 3mm 0; background:var(--red); color:var(--paper); display:grid; grid-template-columns:1fr 84mm; gap:6mm; padding:7mm 6mm 7mm 7mm; overflow:hidden; }
  .prize-star { position:absolute; left:52mm; bottom:-14mm; font-size:62pt; opacity:.16; line-height:1; }
  .prize h2 { margin:3mm 0 4mm; font-size:25pt; line-height:1.04; letter-spacing:-.055em; font-weight:600; }
  .prize p { margin:0; font-size:9pt; line-height:1.7; max-width:70mm; }
  .prize .figure { margin-top:5mm; display:flex; gap:6mm; }
  .prize .figure div { border-top:.25mm solid rgba(244,240,230,.55); padding-top:2mm; }
  .prize .figure b { display:block; white-space:nowrap; font-size:13pt; font-weight:600; letter-spacing:-.04em; }
  .prize .figure span { font:5.8pt var(--mono); letter-spacing:.1em; text-transform:uppercase; opacity:.85; }
  .card { position:relative; background:var(--paper); color:var(--ink); padding:4mm; display:flex; flex-direction:column; justify-content:space-between; gap:2.5mm; }
  .card-top { display:flex; justify-content:space-between; align-items:center; border-bottom:.2mm solid var(--line); padding-bottom:2mm; font:6pt var(--mono); letter-spacing:.1em; text-transform:uppercase; color:var(--muted); }
  .card-top b { color:var(--red); font-weight:600; }
  .card-body { display:grid; grid-template-columns:34mm 1fr; gap:3.5mm; align-items:center; }
  .qr svg { display:block; width:34mm; height:34mm; }
  .field span { display:block; color:var(--muted); font:5.6pt var(--mono); letter-spacing:.1em; text-transform:uppercase; margin-bottom:.8mm; }
  .field code { display:block; font:600 7.6pt/1.45 var(--mono); color:var(--red); overflow-wrap:anywhere; word-break:break-all; }
  .field + .field { margin-top:2.4mm; }
  .prize .card-note { margin:0; max-width:none; color:var(--muted); font:5.8pt/1.6 var(--mono); }

  .howto { display:grid; grid-template-columns:repeat(3,1fr); gap:6mm; margin:5mm 3mm 0; }
  .howto div { border-top:.3mm solid var(--ink); padding-top:2.6mm; }
  .howto .num { display:block; margin-bottom:2mm; color:var(--red); font:6.2pt var(--mono); }
  .howto h3 { margin:0 0 1.2mm; font-size:9.6pt; font-weight:600; letter-spacing:-.02em; }
  .howto p { margin:0; color:var(--muted); font-size:7.4pt; line-height:1.6; }
  .howto code { font:6.8pt var(--mono); color:var(--ink); overflow-wrap:anywhere; }

  .sign { margin:auto 3mm 0; display:grid; grid-template-columns:1fr 1fr; gap:14mm; padding-top:5mm; }
  .sign div { border-top:.3mm solid var(--ink); padding-top:1.8mm; font-size:8.4pt; }
  .sign span { display:block; color:var(--muted); font:6pt var(--mono); letter-spacing:.1em; text-transform:uppercase; margin-top:.8mm; }
  footer { display:flex; justify-content:space-between; gap:5mm; margin:5mm 3mm 0; padding-top:2.4mm; border-top:.15mm solid var(--line); color:var(--muted); font:5.8pt/1.6 var(--mono); }

  .watermark { position:absolute; inset:0; display:flex; align-items:center; justify-content:center; pointer-events:none; }
  .watermark span { transform:rotate(-28deg); font-size:88pt; font-weight:750; letter-spacing:-.05em; color:rgba(183,46,36,.13); border:1.2mm solid rgba(183,46,36,.13); padding:0 8mm; }
  @media print { html,body { background:var(--paper); } .sheet { margin:0; box-shadow:none; } }
</style>
</head>
<body>
<main class="sheet" data-gateway="${e(base)}">
  <header class="topline">
    <div class="brand"><span class="brand-star" aria-hidden="true">✳</span><span>GILLE / HACKATHON<small>Adventsupplagan · 2026</small></span></div>
    <div class="serial">Diplom<br><strong>Nº 01</strong> / 2026</div>
  </header>

  <section class="hero">
    <div>
      <p class="eyebrow red kicker">12 december 2026 · Mariefred</p>
      <h1>Små beslut.<span>Bästa bygget.</span></h1>
      <p class="eyebrow awarded">Tilldelas</p>
      ${name
        ? `<p class="name">${e(name)}</p>`
        : `<p class="name write-line" aria-label="Vinnarens namn skrivs här för hand"></p><span class="write-hint">Vinnarens namn</span>`}
      ${project
        ? `<p class="project">för vinnande bygget <em>${e(project)}</em></p>`
        : name ? "" : `<p class="project-line"><span>för bygget</span><i aria-hidden="true"></i></p>`}
      ${motivation ? `<p class="motivation">${e(motivation)}</p>` : ""}
    </div>
    <div class="poster">
      <div class="stamp" aria-hidden="true"><span>Vinnare</span><strong>12/12</strong><span>Mariefred</span></div>
      <svg viewBox="0 0 500 485" role="img" aria-label="En adventsgran formad av ett beslutsträd, med vinnaren markerad">
        <defs><pattern id="dots" width="20" height="20" patternUnits="userSpaceOnUse"><circle cx="10" cy="10" r=".7" fill="#b9b2a4"/></pattern></defs>
        <rect x="25" y="32" width="450" height="425" fill="url(#dots)"/>
        <g fill="none" stroke="#b72e24" stroke-width="1.6">
          <path d="M250 81V125M250 157V178H174V198M250 178H326V198M174 229V255H102V278M174 255H220V278M326 229V255H280V278M326 255H398V278M102 310V341H60V364M102 341H145V364M220 310V341H204V364M220 341H250V415M280 310V341H296V364M398 310V341H354V364M398 341H440V364"/>
          <path d="M250 125l16 16-16 16-16-16zM174 198l16 16-16 16-16-16zM326 198l16 16-16 16-16-16zM102 278l16 16-16 16-16-16zM220 278l16 16-16 16-16-16zM280 278l16 16-16 16-16-16zM398 278l16 16-16 16-16-16z" fill="#f4f0e6"/>
          <circle cx="60" cy="374" r="10"/><circle cx="145" cy="374" r="10" fill="#b72e24"/><circle cx="204" cy="374" r="10"/><circle cx="296" cy="374" r="10" fill="#b72e24"/><circle cx="354" cy="374" r="10"/><circle cx="440" cy="374" r="10" fill="#b72e24"/>
          <circle cx="296" cy="374" r="17" stroke-width="1.1"/><circle cx="296" cy="374" r="23" stroke-width=".7" stroke-dasharray="2 3"/>
          <path d="M230 420h40M238 427h24M245 434h10"/>
          <path d="M250 33l6 17 18-3-12 14 9 16-18-7-13 13 2-19-17-8 19-3z" fill="#b72e24" stroke-width="1"/>
        </g>
        <g fill="#b72e24" font-family="monospace" font-size="9"><text x="262" y="108">state</text><text x="270" y="171">decide()</text><text x="110" y="246">yes</text><text x="349" y="246">no</text><text x="365" y="328">maybe</text><text x="312" y="404">winner.</text><text x="267" y="455">built something.</text></g>
        <g stroke="#b72e24" stroke-width="1.1"><path d="M83 118v14M76 125h14M403 164v14M396 171h14M57 248v10M52 253h10M415 75v10M410 80h10"/></g>
      </svg>
      <div class="caption"><span>Fig. 01 — Ett beslutsträd som har bestämt sig.</span><span>input → vinnare</span></div>
    </div>
  </section>

  <section class="strip">
    <div><span>Datum</span><strong>12 december 2026</strong></div>
    <div><span>Plats</span><strong>Mariefred</strong></div>
    <div><span>Tema</span><strong>Beslutsmodeller med Berget AI</strong></div>
    <div class="strip-star" aria-hidden="true">✳</div>
  </section>

  <section class="prize">
    <span class="prize-star" aria-hidden="true">✳</span>
    <div>
      <p class="eyebrow">Priset</p>
      <h2>En nyckel till<br>en egen AI-server.</h2>
      <p>Lokala språkmodeller på Magnus inferensserver M5, i en vanlig OpenAI-kompatibel API. Ingen molntjänst, ingen prenumeration. Bara bygg vidare.</p>
      <div class="figure">
        <div><b>${e(millions)}</b><span>tokens</span></div>
        <div><b>${e(expires)}</b><span>giltig t.o.m.</span></div>
      </div>
    </div>
    <div class="card">
      <div class="card-top"><span>API-nyckel</span><b>Personlig · hemlig</b></div>
      <div class="card-body">
        <div class="qr">${qr}</div>
        <div>
          <div class="field"><span>Bas-URL</span><code>${e(base)}/v1</code></div>
          <div class="field"><span>Nyckel</span><code>${e(o.key)}</code></div>
        </div>
      </div>
      <p class="card-note">Skanna QR-koden för att få nyckeln som text. Behandla den som ett lösenord.</p>
    </div>
  </section>

  <section class="howto">
    <div><span class="num">01</span><h3>Peka din klient hit</h3><p>Alla OpenAI-kompatibla verktyg fungerar: sätt bas-URL till <code>${e(base)}/v1</code>.</p></div>
    <div><span class="num">02</span><h3>Skicka nyckeln</h3><p>Som <code>Authorization: Bearer &lt;nyckel&gt;</code>. Kvoten gäller hela året, högst ${e(groupDigits(o.daily))} tokens per dygn.</p></div>
    <div><span class="num">03</span><h3>Välj modell</h3><p><code>GET /v1/models</code> visar vilka modeller som är dina. Saldot finns på <code>GET /portal/me</code>.</p></div>
  </section>

  <section class="sign">
    <div>Magnus Gille<span>Arrangör</span></div>
    <div>Deltagarna, Adventshackathon 2026<span>Juryn</span></div>
  </section>

  <footer><span>© 2026 Magnus Gille Consulting · Adventshackathon</span><span>Små beslut. Stora idéer.</span></footer>
  ${preview ? `<div class="watermark" aria-hidden="true"><span>EXEMPEL</span></div>` : ""}
</main>
</body>
</html>
`;
}
