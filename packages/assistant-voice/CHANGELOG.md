# Changelog

## Unreleased

## 0.2.207 - 2026-12-29

- **Security.** `registerVoiceProxyRoute`'s `authorize` admits only when it returns nothing (or `true`). It still refuses by throwing or returning `false`, and now any other result (`{ ok: false }`, `{ ok: true }`, `null`, `0`) also refuses with `voice_auth_required` and close code 1008, before any connection to the speech service, and logs an error naming the rule. Before, only the literal `false` refused, so a host returning `{ ok: false }` opened the speech connection. Upgrading: an `authorize` that returns a result object to admit must return nothing instead.
- A reply longer than twice the speech limit (8,000 characters by default) that is cut inside a fenced code block says the code is on screen instead of reading the block's code aloud: `speechTextFromAssistant` closes a fence its cut leaves open before replacing code blocks.
- The final flush of streamed speech that ends inside an unclosed code block keeps the prose between earlier, closed blocks: `takeStreamingSpeech(text, true)` replaces only from the open (last) fence, not from the first fence.

## 0.2.206 - 2026-12-23

Entries of the releases after 0.2.0 up to 0.2.206. Those releases did not date their entries, so they are not split by version.

- Its tests take `@fastify/websocket` ^11.3.8 (a development dependency). The range admitted 11.3.2, whose `injectWS` test helper sends `sec-websocket-version` as the number 13, which `ws` 8.23 refuses with 400, so a WebSocket test answered 400 instead of upgrading.
- **Security.** Requires `ws` ^8.23.0, the first release past GHSA-37g9-w4hg-h9qr (published 1 December 2026: a peer that sends many pings makes `ws` before 8.23.0 queue unbounded automatic pongs and exhaust the process's memory). The range admitted 8.20 and later, so an app could keep a vulnerable `ws` in its lock; installing this version moves it.
- The conversation example's voice Stop rejects with a refused Stop's error, which voice shows, now that `@jskit-ai/assistant-runtime`'s `runtime.cancel()` resolves `{ ok: false, error }` for a refusal.
- A muted microphone no longer becomes words: the speech service's recognition session adds noise of at most one 16-bit step to every sample it feeds the recognizer, as Kaldi's dither does, from a fixed sequence so the same recording gives the same words. Exact zeros (digital silence, and `finish()`'s lookahead) are outside what the model learned from: on ten seconds of them, a continuous session with the default Cori pack heard "And" and "I am" and offered both as turns, where noise of one step, or -60 dBFS noise, gave nothing. `speechEngine.test.js` checks the fed samples; `nativeSpeech.test.js` (real models) hears nothing in ten seconds of silence, before speech and after a committed turn.
- The speech service keeps the last word of a recording that ends on it: `finish()` feeds the recognizer 0.75 seconds of silence by default (`recognizerTailPaddingSeconds`), not 0.45. Measured with the default Cori pack on its own synthesized speech, 0.45 and 0.6 seconds dropped the end of the last word ("Please check the latest version." was heard as "...the latest vers", and "save it" lost "it" at 0.45), and 0.75 seconds and more kept both, so a push-to-talk released right after the last word lost it. 0.75 is the least measured value that keeps it. A pack's `speech.json` still overrides it (0 to 3 seconds).
- The speech service is a generic service with clients, like a database. Its host writes a credentials file (`jskit.assistant-voice.credentials.v1`) naming each client with the SHA-256 of each of its tokens and an optional `maximumConnections`; the service holds only the hashes, picks a rewrite up within a second without a restart, and ends a removed token's sessions with `voice_access_revoked`. `createVoiceDaemon({ engine, credentialsFile })` replaces `accessKey`, and `createVoiceClientToken()`, `voiceTokenSha256(token)` and `parseVoiceCredentials(document)` come from `/server`. Upgrading: the HMAC tokens are gone with no compatibility path (`createVoiceAccessToken`, `verifyVoiceAccessToken`, the daemon's `authorize`/`handleRequest` hooks, `revokeTenant`, and `jskit-assistant-voice token`/`--key-file`); give each application a new token from `createVoiceClientToken()`, list its hash in the credentials file and pass `serve --credentials-file PATH`. `resolveVoiceProxyConfig` also takes the token's value as `accessToken`.
- `/health` adds `protocolVersion`, `versions` (package and native runtime versions) and `credentialsSha256`, the SHA-256 of the credentials file in use, which changes only after revoked sessions have ended. `GET /v1/catalogue` (with a token) lists `recognitionModels` (with their `hotwords` and `spellings` counts) and voices with the sample rates, read by `readVoiceServiceCatalogue(config)`. The `/v1/voice` WebSocket and `/voices` are unchanged.
- An access log: one JSON line on standard output per connection (`voice.connection`: client, start, end, seconds of audio heard, characters spoken, how it closed; never audio or words), per credentials load or change (`voice.credentials`: clients added, removed and changed, sessions ended) and per refused credentials file (`voice.credentials.refused`).
- Recognition and synthesis run in pools of worker processes (`@jskit-ai/assistant-voice-sherpa`: one per CPU, `serve --workers`, `--recognition-workers`, `--synthesis-workers`), so connections are heard and answered at once instead of one phrase at a time. An engine declares its `concurrency`, and the connection limits default from it (`maximumConnections` 8, `maximumConnectionsPerClient` 2 per recognition worker; `maximumQueuedSpeech` 4 per synthesis worker).
- `serve --hotwords-file` adds a host's words to JSKIT's 48 recognizer hotwords, and `serve --spellings-file` adds a host's spellings (`spoken phrase => Written form` per line) to JSKIT's, a host's winning on a clash. `parseRecognitionHotwords` and `parseRecognitionSpellings` (from `/shared/protocol`) check a file, naming the bad line and why, by the rules the engines apply (`recognitionHotwords`, `recognitionSpellings`), so a host can refuse a setting before the service would. `prepare --hotwords-file` is removed: a pack's hotwords are JSKIT's.
- `@jskit-ai/assistant-voice/stand-in` exports `createStandInSpeechEngine()`, an engine with no model for a host's tests, and `runVoiceCli(argv, { createEngine })` runs the real service on it; `createDaemon` is removed from `runVoiceCli`.
- `ConversationDialog` imports `VCard` and `VDialog` from their own Vuetify entries instead of `vuetify/components`, so a test that loads the voice host's source (vitest inlines it, without tree-shaking) no longer loads and transforms every Vuetify component: 3.7 s of a 7.6 s Vibe64 test file. What it renders is unchanged.
- A still avatar for thumbnails: `useVoiceAvatar` reads `still: true` from its props, and `VoiceAvatar` has a `still` prop. A still avatar holds its state's expression: it never blinks, gestures, cycles expressions or moves its mouth, and `reducedMotion` is true for it as when the person prefers reduced motion.
- Icons are Material Symbols `$aliases` (from `@jskit-ai/material-web`) instead of `@mdi/js` paths, and text uses Vuetify 4's Material 3 type classes (`text-body-large`, `text-title-medium`, ...) instead of Material 2 ones, which Vuetify 4 no longer styles. Upgrading: see the guide's [Move an app to the Material 3 defaults](https://mobily-enterprises.github.io/jskit-ai/guide/app-setup/material-3-migration).
- The browser's missing microphone audio support names its sentence (`assistant.voice.errors.microphoneUnsupported`), so a translated app shows it in its language. The English message is unchanged.
- `useVoiceLauncher` makes the click that ends a pointer hold do nothing wherever it lands, not only on the launcher. A hold that opens something over its launcher, as a full-screen `ConversationDialog` does below 600 pixels, no longer has the lifted finger press that dialog's Close, which ended voice and discarded the held words. The next press, or a keyboard or assistive click, ends the watch, so a release that makes no click (a long press on Android) leaves the person's next click alone; before, the launcher's next pointer click was swallowed when its hold was disabled. The launcher's own `click` now only taps.

### New message keys (1)

<details><summary>Key list</summary>

- `jskit.assistant.voice.errors.microphoneUnsupported`

</details>

### Codes (1)

Error, field-error and message codes this package now sends, with their English. Undotted codes kept their existing values and render from `jskit.errors.<code>`.

| Code | English |
| --- | --- |
| `assistant.voice.errors.microphoneUnsupported` | This browser does not support microphone audio processing. |

## 0.2.0 - 2026-10-29

- Translation ready: every user-visible text is a message key with its English in `locales/en.json`, so an app translates it by supplying translation files only. With no translations, texts and behaviour are unchanged. See the guide "Translating a JSKIT app".

### New message keys (146)

All keys in `locales/en.json` (exported as `./locales/en.json`) are new in this version.

<details><summary>Key list</summary>

- `jskit.assistant.voice.assistant`
- `jskit.assistant.voice.dialog.label`
- `jskit.assistant.voice.dialog.minimize`
- `jskit.assistant.voice.dialog.close`
- `jskit.assistant.voice.dialog.modes`
- `jskit.assistant.voice.dialog.talk`
- `jskit.assistant.voice.dialog.text`
- `jskit.assistant.voice.host.close`
- `jskit.assistant.voice.host.switchPrompt`
- `jskit.assistant.voice.host.thisConversation`
- `jskit.assistant.voice.host.anotherConversation`
- `jskit.assistant.voice.host.stayHere`
- `jskit.assistant.voice.host.discardAndSwitch`
- `jskit.assistant.voice.host.switch`
- `jskit.assistant.voice.host.stopWork`
- `jskit.assistant.voice.host.reopen`
- `jskit.assistant.voice.conversation.listening`
- `jskit.assistant.voice.conversation.speaking`
- `jskit.assistant.voice.conversation.captions`
- `jskit.assistant.voice.conversation.recognizedWords`
- `jskit.assistant.voice.conversation.you`
- `jskit.assistant.voice.conversation.youHearing`
- `jskit.assistant.voice.conversation.youNotSent`
- `jskit.assistant.voice.conversation.latestAnswer`
- `jskit.assistant.voice.controls.label`
- `jskit.assistant.voice.controls.sendOrDiscard`
- `jskit.assistant.voice.controls.listening`
- `jskit.assistant.voice.controls.recordingFinish`
- `jskit.assistant.voice.controls.finishSpeech`
- `jskit.assistant.voice.controls.connecting`
- `jskit.assistant.voice.controls.releaseToSend`
- `jskit.assistant.voice.controls.pause`
- `jskit.assistant.voice.controls.talk`
- `jskit.assistant.voice.controls.notSent`
- `jskit.assistant.voice.controls.soundBlocked`
- `jskit.assistant.voice.controls.enableSound`
- `jskit.assistant.voice.controls.review`
- `jskit.assistant.voice.controls.reviewMessage`
- `jskit.assistant.voice.controls.discard`
- `jskit.assistant.voice.controls.sending`
- `jskit.assistant.voice.controls.send`
- `jskit.assistant.voice.controls.stopTargetSpeaking`
- `jskit.assistant.voice.controls.stopSpeaking`
- `jskit.assistant.voice.controls.talkHint`
- `jskit.assistant.voice.controls.readAloudOff`
- `jskit.assistant.voice.controls.readAloudOn`
- `jskit.assistant.voice.controls.spokenRepliesOn`
- `jskit.assistant.voice.controls.spokenRepliesOff`
- `jskit.assistant.voice.controls.tapToPause`
- `jskit.assistant.voice.controls.tapForHandsFree`
- `jskit.assistant.voice.settings.title`
- `jskit.assistant.voice.settings.speakingVoice`
- `jskit.assistant.voice.settings.speakingVoiceHint`
- `jskit.assistant.voice.avatar.label`
- `jskit.assistant.voice.status.interrupted`
- `jskit.assistant.voice.status.needsAttention`
- `jskit.assistant.voice.status.starting`
- `jskit.assistant.voice.status.active`
- `jskit.assistant.voice.status.off`
- `jskit.assistant.voice.status.reconnecting`
- `jskit.assistant.voice.status.connecting`
- `jskit.assistant.voice.status.openingMicrophone`
- `jskit.assistant.voice.status.openingMic`
- `jskit.assistant.voice.status.listeningToYou`
- `jskit.assistant.voice.status.listening`
- `jskit.assistant.voice.status.targetSpeaking`
- `jskit.assistant.voice.status.speaking`
- `jskit.assistant.voice.status.preparingSpeech`
- `jskit.assistant.voice.status.thinking`
- `jskit.assistant.voice.status.sending`
- `jskit.assistant.voice.status.review`
- `jskit.assistant.voice.status.microphoneMuted`
- `jskit.assistant.voice.status.transcribing`
- `jskit.assistant.voice.status.holdToSpeak`
- `jskit.assistant.voice.status.preparingMicrophone`
- `jskit.assistant.voice.status.live`
- `jskit.assistant.voice.narration.murmur`
- `jskit.assistant.voice.speech.codeOnScreen`
- `jskit.assistant.voice.speech.sqlOnScreen`
- `jskit.assistant.voice.speech.detailsInChat`
- `jskit.assistant.voice.speech.image`
- `jskit.assistant.voice.speech.link`
- `jskit.assistant.voice.errors.notAccepted`
- `jskit.assistant.voice.errors.setupTimeout`
- `jskit.assistant.voice.errors.finishAndReview`
- `jskit.assistant.voice.errors.microphoneNotReady`
- `jskit.assistant.voice.errors.recordingInterrupted`
- `jskit.assistant.voice.errors.noSpeech`
- `jskit.assistant.voice.errors.couldNotContinue`
- `jskit.assistant.voice.errors.interruptedRecording`
- `jskit.assistant.voice.errors.interrupted`
- `jskit.assistant.voice.errors.speechStalled`
- `jskit.assistant.voice.errors.notConnected`
- `jskit.assistant.voice.errors.playbackUnsupported`
- `jskit.assistant.voice.errors.soundBlocked`
- `jskit.assistant.voice.errors.busy`
- `jskit.assistant.voice.errors.serviceCouldNotContinue`
- `jskit.assistant.voice.errors.invalidResponse`
- `jskit.assistant.voice.errors.conversationRequired`
- `jskit.assistant.voice.errors.connectTimeout`
- `jskit.assistant.voice.errors.couldNotConnect`
- `jskit.assistant.voice.errors.unreachable`
- `jskit.assistant.voice.errors.closedWhileConnecting`
- `jskit.assistant.voice.errors.microphoneInUse`
- `jskit.assistant.voice.errors.microphoneBehind`
- `jskit.assistant.voice.errors.microphoneDenied`
- `jskit.assistant.voice.errors.microphoneUnavailable`
- `jskit.assistant.voice.errors.pageSuspended`
- `jskit.assistant.voice.errors.speechNotConfigured`
- `jskit.assistant.voice.errors.noLongerAvailable`
- `jskit.assistant.voice.errors.hostDisposed`
- `jskit.assistant.voice.errors.notAvailable`
- `jskit.assistant.voice.errors.finishBeforeEnding`
- `jskit.assistant.voice.protocol.chooseVoice`
- `jskit.assistant.voice.daemon.operationFailed`
- `jskit.assistant.voice.daemon.speechFailed`
- `jskit.assistant.voice.daemon.queueClosing`
- `jskit.assistant.voice.daemon.queueUnavailable`
- `jskit.assistant.voice.daemon.capacityBusy`
- `jskit.assistant.voice.daemon.speechTooFast`
- `jskit.assistant.voice.daemon.audioWithoutRecording`
- `jskit.assistant.voice.daemon.noRecording`
- `jskit.assistant.voice.daemon.voiceUnavailable`
- `jskit.assistant.voice.proxy.voicesUnavailable`
- `jskit.assistant.voice.proxy.notInstalled`
- `jskit.assistant.voice.proxy.unreachable`
- `jskit.assistant.voice.proxy.busy`
- `jskit.assistant.voice.proxy.sessionFailed`
- `jskit.errors.voice_turn_id_invalid`
- `jskit.errors.voice_control_size_invalid`
- `jskit.errors.voice_control_json_invalid`
- `jskit.errors.voice_control_object_required`
- `jskit.errors.voice_control_type_invalid`
- `jskit.errors.voice_input_sample_rate_invalid`
- `jskit.errors.voice_segment_invalid`
- `jskit.errors.voice_revision_invalid`
- `jskit.errors.voice_speech_text_invalid`
- `jskit.errors.voice_audio_frame_invalid`
- `jskit.errors.voice_utterance_too_long`
- `jskit.errors.voice_recognition_backpressure`
- `jskit.errors.voice_speech_not_active`
- `jskit.errors.voice_access_revoked`
- `jskit.errors.voice_playback_backpressure`
- `jskit.errors.voice_auth_required`
- `jskit.errors.voice_frame_too_large`
- `jskit.errors.voice_connecting`

</details>

### Codes (33)

Error, field-error and message codes this package sends, with their English. Undotted codes kept their existing values and render from `jskit.errors.<code>`.

| Code | English |
| --- | --- |
| `assistant.voice.protocol.chooseVoice` | Choose an available voice before starting speech. |
| `assistant.voice.daemon.operationFailed` | Voice operation failed. |
| `assistant.voice.daemon.speechFailed` | Speech could not be generated. |
| `assistant.voice.daemon.queueClosing` | Voice speech queue is shutting down. |
| `assistant.voice.daemon.queueUnavailable` | Voice speech queue is unavailable. |
| `assistant.voice.daemon.capacityBusy` | Voice speech capacity is currently busy. Try again shortly. |
| `assistant.voice.daemon.speechTooFast` | Speech is arriving faster than playback. |
| `assistant.voice.daemon.audioWithoutRecording` | Audio arrived without an active recording. |
| `assistant.voice.daemon.noRecording` | No matching voice recording is active. |
| `assistant.voice.daemon.voiceUnavailable` | This voice is unavailable. Choose another voice. |
| `assistant.voice.proxy.voicesUnavailable` | Speaking voices could not load. Check the speech service and retry. |
| `assistant.voice.proxy.notInstalled` | Voice is not installed on this server. |
| `assistant.voice.proxy.unreachable` | Voice service could not be reached. |
| `assistant.voice.proxy.busy` | Voice is busy. Try again shortly. |
| `assistant.voice.proxy.sessionFailed` | Voice could not open for this conversation. |
| `voice_turn_id_invalid` | Voice control messages require a valid turn ID. |
| `voice_control_size_invalid` | Voice control message size is invalid. |
| `voice_control_json_invalid` | Voice control messages must be valid JSON. |
| `voice_control_object_required` | Voice control messages must be JSON objects. |
| `voice_control_type_invalid` | Unsupported voice control type: {type}. |
| `voice_input_sample_rate_invalid` | Voice input must be {sampleRate} Hz mono PCM. |
| `voice_segment_invalid` | Choose the current spoken phrase. |
| `voice_revision_invalid` | Choose the current recognized utterance. |
| `voice_speech_text_invalid` | Speech text must contain 1-{maximum} characters. |
| `voice_audio_frame_invalid` | Voice audio frames must contain bounded 16-bit mono PCM. |
| `voice_utterance_too_long` | Voice recordings are limited to {seconds} seconds. |
| `voice_recognition_backpressure` | Speech recognition fell behind. Your recording may be incomplete; review the recognized words. |
| `voice_speech_not_active` | No matching speech stream is open. |
| `voice_access_revoked` | This application's voice access was revoked. |
| `voice_playback_backpressure` | Voice playback fell behind. Speech stopped; the answer remains in chat. |
| `voice_auth_required` | Voice access was denied. |
| `voice_frame_too_large` | Voice message is too large. |
| `voice_connecting` | Voice is still connecting. Try again. |
