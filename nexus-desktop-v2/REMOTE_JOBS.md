# Remote prompts & evals on a Windows client

The Nexus server (Linux) can send prompts and evals to this desktop client and collect
tokens/sec, latency, CPU/RAM, temperature and pass/fail results — no inbound ports needed on the PC.
The client opens an outbound HTTPS connection to the server and listens for jobs.

## 1. Run the client on Windows

Prerequisites: Windows 10/11 x64, Node 20+.

```powershell
cd nexus-desktop-v2
npm install
npm start                 # dev run
# or build installers:  npm run build   (creates NSIS installer + portable .exe in dist/)
```

`bin\win-x64\llama-server.exe` (+ ggml DLLs) is already bundled.

## 2. Connect it to the server

1. In the app, enter the server URL (e.g. `https://<your>.trycloudflare.com`) and log in.
2. The device registers itself and appears under **Monitor → Devices** and in **Remote Eval**.
3. Download a GGUF model to the device (Deploy page push, or the app's model list), or pass
   `model` in the job and the client will load it.

Keep the app running (closing the window hides it to the tray). To stop accepting remote work,
set `"allowRemoteJobs": false` in `%APPDATA%\<app>\config.json` and restart the app.

## 3. Send work from the server

Web UI: **Remote Eval** in the sidebar (presets: smoke test, mini eval, thermal soak).

API (owner of the device only; needs a user login token):

```bash
# prompts
curl -X POST $SERVER/api/mobile/jobs -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"deviceId":"<id>","kind":"prompt","prompts":["Hello"],"maxTokens":128}'

# eval with expected answers; repeat=20 gives a sustained-load / throttling test
curl -X POST $SERVER/api/mobile/jobs -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"deviceId":"<id>","kind":"eval","model":"qwen3-0.6b-q4_k_m.gguf",
       "items":[{"id":"q1","prompt":"Capital of France? One word.","expectContains":"paris"}]}'

curl "$SERVER/api/mobile/jobs?id=<jobId>"  -H "Authorization: Bearer $TOKEN"   # results + summary
curl -X DELETE "$SERVER/api/mobile/jobs?id=<jobId>" -H "Authorization: Bearer $TOKEN"  # cancel
```

If the device is offline the job is queued and runs when it reconnects. The server keeps jobs in
memory (lost on server restart). Jobs run one at a time per device.

## 4. Temperature / power on Windows

Values of `0`/`n/a` mean the sensor isn't readable. The client tries, in order:

| Source | Gives | Setup |
|---|---|---|
| `nvidia-smi` | GPU temp, power draw, GPU utilisation | Installed with NVIDIA drivers |
| LibreHardwareMonitor web server | **CPU temp** (+ GPU temp for AMD/Intel) | Run LibreHardwareMonitor → Options → *Remote Web Server* → Run (port 8085) |
| WMI thermal zones | Coarse CPU/board temp | Built in, but many desktop boards don't expose it; one class needs admin |

For trustworthy CPU heat data on a typical PC, use LibreHardwareMonitor.
`thermalSource` is reported with each metrics update so you can see which source was used.

## What the summary tells you

- **avg / min tok/s, p50 / p95 latency, TTFT** per prompt.
- **Peak temperature** (hotter of CPU/GPU) and avg CPU.
- **Throttle ratio** — tok/s of the last third of a run ÷ first third. Below ~0.85 suggests thermal throttling; use *Repeat* ≥ 10 to get one.
- **Pass rate** for evals (`expectContains` substring or `expectRegex`).

Not covered: content-safety scoring of outputs; battery telemetry (reported as 100).
