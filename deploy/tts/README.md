# Text to speech through the gateway (INFER-706)

`POST /v1/audio/speech` turns Swedish text into a WAV file. A client calls the gateway with a key
of scope `tts`; the gateway calls a Piper sidecar on the CPU over a UNIX socket. The sidecar has no
network, no GPU and no account of its own, and neither part logs or stores the text or the audio.
Long sentences are spoken in pieces, which keeps the sidecar's memory below about 650 MB.
The route is off until `HOMESERVER_TTS_SOCKET` is set. Hermes is not changed: its own Piper, its
toolsets and `launch.py` stay as they are, and Edge TTS stays off.

The request and its limits are in `docs/gateway-api-contract.md`.

| File | What |
|---|---|
| `tts-server.py` | The sidecar: `POST /speak`, `GET /health`, one text at a time |
| `gille-tts.service` | Its unit: dynamic user, group `gille-gateway`, 1 GiB memory, two CPU cores |
| `install.sh` | `plan`, `install`, `verify`, `remove` |
| `copy-packages.py` | Copies the pinned Piper packages from the Hermes release |

## Owner steps on the M5

Each step needs the owner's yes. The Hermes voice environment (INFER-613) must be installed, since
Python, Piper and the voice are copied from it.

1. Deploy a gateway that has this route.
2. From a clean checkout of merged main: `sudo bash deploy/tts/install.sh plan`, then `install`
   inside a maintenance window (the exact command is at the top of the script). It ends by
   speaking one sentence as the gateway's account and checking that other accounts are kept out.
3. Set `HOMESERVER_TTS_SOCKET=/run/gille-tts/tts.sock` in `gateway.env` and restart the gateway.
4. Mint one key per client, for example
   `keys mint --alias dashboard-tts --tier guest --scope tts --models piper-sv --rpm 10 --parallel 1 --ttl 2592000`.
   Set `--tpm` and `--daily` too: one character counts as one token.
5. Try it:

   ```bash
   curl -fsS "$GATEWAY/v1/audio/speech" -H @key-header.txt -H 'content-type: application/json' \
     -d '{"model":"piper-sv","input":"Hej, det här är ett prov."}' -o prov.wav
   ```

## Turn it off

Empty `HOMESERVER_TTS_SOCKET` and restart the gateway: the route answers 404 again. Then
`sudo bash deploy/tts/install.sh remove`. Before rolling the gateway back below the version that
added the scope, run `keys revoke --scope tts --confirm`: an older gateway reads a stored `tts` key
as `inference`.
