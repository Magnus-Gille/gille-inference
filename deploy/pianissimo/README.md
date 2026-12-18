# Pianissimo speech-to-text sidecar (INFER-610)

Optional Swedish transcription model `pianissimo-sv` for `POST /v1/audio/transcriptions`.
It is Klang's [Pianissimo](https://huggingface.co/KlangAI/pianissimo-sv) (CC BY 4.0), a
FastConformer-TDT fine-tune of Parakeet v3, in its ONNX int8 export
([`KlangAI/pianissimo-sv-onnx`](https://huggingface.co/KlangAI/pianissimo-sv-onnx), about 660 MB,
about 35× realtime on 4 CPU threads, roughly 1.5 GB RSS for a 30 s clip).

It runs on the CPU only. It never opens `/dev/kfd` or `/dev/dri`, so it does not take the GPU lease
or GTT memory and can stay resident next to the served LLM. The gateway still routes requests
through normal admission, so maintenance windows and owner preemption apply unchanged.

## Contract

`pianissimo-server.py` speaks the subset of whisper.cpp's `whisper-server` `POST /inference`
contract that the gateway uses: a multipart `file` and `language` (`sv` or `auto`; anything else
gets 400). It returns `{task, language, duration, text}`. It binds loopback only, reads the model
from a pinned local directory, never downloads anything, and logs no audio or text. `GET /health`
answers `{"status":"ok"}`.

It handles one clip at a time, from the first body byte through recognition. A concurrent request
waits up to 30 s and then gets 503. Clips longer than `--max-seconds` (default 120) and WAVs outside
8–192 kHz are refused with 400 rather than truncated, and every malformed input becomes a 400
instead of a traceback. It is made for spoken turns; long recordings belong on `whisper-1`.

## Install (owner step, needs sudo; INFER-610)

1. Download the pinned snapshot (only the int8 files) into an immutable, root-owned directory and
   record the revision and hashes beside it:

   ```bash
   hf download KlangAI/pianissimo-sv-onnx \
     --include config.json vocab.txt nemo128.onnx 'encoder-model.int8.onnx' 'decoder_joint-model.int8.onnx' \
     --local-dir /opt/gille-pianissimo/models/pianissimo-sv-onnx
   # Record the commit hf resolved, then:
   (cd /opt/gille-pianissimo/models/pianissimo-sv-onnx && sha256sum * > SHA256SUMS)
   ```

2. Create a venv with `onnx-asr[cpu]==0.13.0` (it brings `onnxruntime` and `numpy`) and copy
   `pianissimo-server.py` into `/opt/gille-pianissimo/`.
3. Resolve the `/operator-resolve` placeholders in `gille-pianissimo.service`, install it as
   `/etc/systemd/system/gille-pianissimo.service`, then
   `systemctl enable --now gille-pianissimo` and check
   `curl -s http://127.0.0.1:8094/health`.
4. Set `HOMESERVER_PIANISSIMO_URL=http://127.0.0.1:8094` in the gateway env file and restart the
   gateway through the normal deploy path. Before that, the model is neither listed nor routable.
   An unset URL returns `400 model_not_found`.

Rollback: unset `HOMESERVER_PIANISSIMO_URL`, restart the gateway, then
`systemctl disable --now gille-pianissimo`.
