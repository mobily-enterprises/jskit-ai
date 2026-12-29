# Changelog

## Unreleased

## 0.1.254 - 2026-12-29

- `createSherpaSpeechEngine` refuses `recognizerThreads` or `synthesizerThreads` outside 1 to 8, and `recognizerActivePaths` outside 1 to 64, with a TypeError naming the limit, as it does for worker counts. They were quietly replaced by the default (1 or 16). A host that passed a number as a string now passes the number.
- `jskit-assistant-voice serve` refuses a count option (`--workers`, `--recognition-workers`, `--synthesis-workers`, `--stt-threads`, `--stt-active-paths`, `--tts-threads`, `--max-connections`, `--max-connections-per-client`, `--max-queued-speech`, or its environment variable) that is not a whole number of at least 1, naming the option, before it loads an engine. It was quietly replaced by the default. An empty environment variable still counts as unset.
- `jskit-assistant-voice serve` takes `--port 0` (or `JSKIT_VOICE_PORT=0`) to let the system choose a free port, which `runVoiceCli` returns as `address.port`, so a host's tests need not pick one. It refuses a port that is not a whole number from 0 to 65535, naming `--port`, before it loads an engine. An empty environment variable still counts as unset.
- `createRecognitionProcess` and `createSynthesisProcess` take `requestTimeoutMs`, defaulting to the 15-second and 60-second watchdogs they had.
- `jskit-assistant-voice help` lists `--stt-threads`, `--stt-active-paths`, `--tts-threads`, `--retain-downloads` and `--archive-seed-root`.

## 0.1.253 - 2026-12-23

No entries were recorded for the releases up to 0.1.253.
