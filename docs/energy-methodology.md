# Energy and CO2e per request

Method version `m5-1.0.0` (INFER-747). Responses from the M5 gateway carry `usage.emissions`; this
page says what each figure covers, and which ones are measured.

```json
"usage": {
  "prompt_tokens": 800, "completion_tokens": 400, "total_tokens": 1200,
  "emissions": {
    "co2e_grams": 0.0855,
    "energy_kwh": 0.00019,
    "operational": { "co2e_grams": 0.0015, "energy_kwh": 0.00019 },
    "embodied": { "co2e_grams": 0.084 },
    "grid": { "region": "sweden", "carbon_intensity_gco2e_per_kwh": 8 },
    "methodology": "https://github.com/Magnus-Gille/gille-inference/blob/main/docs/energy-methodology.md",
    "methodology_version": "m5-1.0.0"
  }
}
```

(Illustrative numbers: about 8 seconds alone on the machine at 85 W.)

## Format

The shape is `ApiEmissions` from Berget AI's
[`@bergetai/co2-calculator`](https://github.com/berget-ai/co2-calculator) 1.1.1 (MIT), described
there as the shape providers are asked to return inside the OpenAI `usage` object. Field names, units
and nesting are unchanged. `methodology` and `methodology_version` point here because the figures come
from our method, not from Berget's calculator. The two are therefore not directly comparable.

## Measured and estimated

| Field | Kind | Basis |
|---|---|---|
| `energy_kwh` | Measured power, shared by rule | SoC power sensor, see below |
| `operational.co2e_grams` | Calculated | `energy_kwh` × grid intensity |
| `grid.carbon_intensity_gco2e_per_kwh` | Published yearly average | 8 g/kWh for Sweden, location-based (IEA 2024, as used in Berget's METHODOLOGY.md §2.1). Not the mix at the time of the request |
| `embodied.co2e_grams` | **Rough estimate** | See below |
| `co2e_grams` | Sum | `operational` + `embodied`. Model training is not included |

On the Swedish grid the estimated `embodied` part is by far the larger one. Use `energy_kwh` to compare
requests or models.

## What the sensor covers

The gateway reads amdgpu's `power1_average` four times a second while anything runs, otherwise once a
second, and when a request starts. A response never waits for a reading: the stretch after the last
one uses that reading, normally at most a quarter of a second old. The
[kernel documentation](https://docs.kernel.org/gpu/amdgpu/thermal.html) defines it as the average power
of the SoC, which on an APU includes the CPU.

It does not cover memory modules, disk, fans, network or power-supply losses. No meter is connected at
the wall, so the size of that gap is unknown and `energy_kwh` is a **lower bound** for the whole
computer. Nothing is added to make up for it. There is no data-centre cooling, so no PUE factor is used.

## Sharing between requests

- At each moment the power is split equally between the requests that hold a slot on the M5: chat,
  embeddings, decisions, audio, images, MCP `ask` and delegated work. The idle draw is included.
- Queueing is not counted. Loading a model for the request is.
- Equal shares ignore that one request may work the GPU harder than another at the same time.
- Work outside the gateway (backups, builds, rendering) is charged to whichever requests are active.
- A request is measured only if a reading was taken at least 0.1 seconds after it started. Requests
  shorter than 0.1 seconds are never measured, those over about 0.4 seconds normally always. The
  usage summary shows `measured_requests` beside `requests`, so its energy leaves the others out.
- Requests shorter than about a second are uncertain, because the sensor value is itself an average.
  After an idle period they tend to come out too low.
- When no request is active the energy belongs to nobody. It shows only in the host total.
- If a reading fails, or readings are more than 2 seconds apart, the request is unmeasured and gets no
  `emissions` object. Nothing is filled in.

## Embodied carbon

`embodied = share of machine time × manufacturing carbon ÷ (lifetime × utilization)`

| Input | Value | Source |
|---|---|---|
| Manufacturing | 165 kg CO2e | **Proxy.** No footprint is published for this computer. Apple's Mac Studio (M1 Max, 32 GB): 262 kg in total, 63 % manufacturing ([Boavizta dataset](https://github.com/Boavizta/environmental-footprint-data)). Our machine has 128 GB of memory, so the true value is probably higher |
| Lifetime | 5 years | Berget's assumption |
| Utilization | 10 % | Berget's anchor for "your own server"; not measured here |

## Settings

`HOMESERVER_ENERGY=off` removes the feature. The estimates can be replaced with
`HOMESERVER_ENERGY_GRID_REGION`, `HOMESERVER_ENERGY_GRID_GCO2E_PER_KWH`, `HOMESERVER_ENERGY_EMBODIED_KG`,
`HOMESERVER_ENERGY_LIFETIME_YEARS` and `HOMESERVER_ENERGY_UTILIZATION`. A host without the sensor
reports nothing.

## Use over time

`GET /v1/api-keys/{id}/usage?start_date=YYYY-MM-DD&end_date=YYYY-MM-DD` sums a key's requests, tokens and
emissions, in total, per UTC day and per model. Path and parameters follow
[Berget's API](https://api.berget.ai/openapi.json) (at most 90 days, otherwise `416`); without dates it
covers the last 30 days. Berget publishes no response schema, so the body is ours:

```json
{
  "object": "api_key.usage", "id": "my-key", "start_date": "2026-12-01", "end_date": "2026-12-28",
  "requests": 12, "measured_requests": 11, "prompt_tokens": 9000, "completion_tokens": 4000,
  "emissions": { "...": "as above, for the 11 measured requests; null if there are none" },
  "daily": [{ "date": "2026-12-28", "requests": 12, "...": "same fields" }],
  "models": [{ "model": "qwen4-35b-a3b-loom", "requests": 12, "...": "same fields" }]
}
```

- `requests` counts what was let in, including a few MCP calls that stopped before the model started. Those
  are unmeasured.
- `{id}` is `me` or the key's own alias. Any other id answers `404`, whether or not it exists.
- Keys limited to certain routes (`ask`, `render`, `tts`, `maintenance`, monitor and connector sign-ins)
  cannot call it. An admin key can read their use by alias.
- History follows the exact key: after a rotation, `me` starts from zero.
- Shared static keys are refused, because their users would see each other's use.
- An admin key can read any alias, and also gets `host.daily`: `energy_kwh` for the SoC around the clock,
  `active_kwh` while at least one request ran, and `measured_hours`. The difference is idle energy.
- CO2e for past requests is calculated with the current settings.
- `embodied` is proportional to shared machine time, so together with the response time it hints at how
  many others were active. It says nothing about who or what.
