# Interruptible playback

From `voice/`, run `bun install` once, then `bun run start`. Bun loads this folder's `.env`.
Install Bun and uv first. The server runs the inference worker using uv.
uv installs the locked Python 3.12 dependencies on first run, including CPU
PyTorch and torchaudio. Open the printed localhost URL in Chromium.
Wear headphones to prevent speaker bleed and click **Play Diamonds**.
Allow microphone access and wait for **Playing · mic active**.

- Speak to stop playback. The page and browser console log `interrupted at X ms` once.
- Stay silent on another run to hear the whole clip and see `Playback complete`.
- **Stop** ends a run manually. Each run releases the microphone.

The browser plays `assets/audio/Rihanna - Diamonds.mp3`. The audio
worklet sends mono 16 kHz float32 microphone samples to Bun over a
loopback WebSocket in 512-sample frames. The server uses the PyTorch
model bundled with silero-vad, with one CPU thread and separate recurrent
state per connection. The server preloads one worker and resets it before
reuse. Extra simultaneous sessions have independent workers.
The demo does not save microphone audio locally.

X measures elapsed playback on the browser audio clock. It includes time
for input buffering, 32 ms frames, inference and local messaging. Already
buffered output may remain audible briefly.

## Voice activity detection

Silero runs on 512-sample frames. The TypeScript server and PyTorch worker
exchange binary audio and confidence scores over local pipes. Offline Vosk
uses a separate decoding thread. One idle worker stays in memory until the
server exits, so warm-up can overlap the browser opening.

A clear rising onset can interrupt on its first high-confidence frame.
Ordinary onsets need two frames above the start threshold (0.50, or 0.65
in noise). Weak onsets near the background level may require three. After
speech starts, the continuation threshold is 0.35. This filters isolated
spikes but cannot reliably distinguish nearby speakers, coughs or intent.
The preceding 320 ms of audio is retained for ASR.

Open Session log after a turn to see mean Silero inference time and worker
round-trip time over the frames since the previous endpoint, including idle
silence. Round trip includes inference. Rejected bursts count unconfirmed
onsets and are not a count of verified false positives.

Run `bun run bench:vad` from this folder with ffmpeg installed. Optionally
pass a local audio file as the final argument. This runs faster than real
time, checks model reset consistency and reports frame processing latency,
excluding capture, frame accumulation, playback and cloud calls.

## Streaming transcription

Without a cloud API key, first launch downloads and checks the small US English Vosk model (~40 MB)
in `.models/`. Vosk recognition runs locally. After the music stops on speech,
the microphone stays active across turns. Vosk receives 320 ms of buffered
audio before detection plus each new frame. Watch the browser or terminal
for changing partial hypotheses and one final transcript. Transcripts
remain in the logs even though audio is not saved.

AssemblyAI and Deepgram keep one STT WebSocket open from mic activation
until **Stop**. Idle connection time may incur charges. The session log
shows connection and retry events. After a disconnect, retries start at
500 ms and back off to 15 seconds. The server can replay up to 12 seconds
of the current turn on reconnect. Longer turns may need repeating.

AssemblyAI uses [balanced semantic turn detection](https://www.assemblyai.com/docs/streaming/turn-detection).
The first decision from the model or local timer wins. A stable partial
can trigger a request for a final transcript after 160 ms for stop or pause,
256 ms for greetings, 320 ms for question marks, 512 ms for completed
sentences or 864 ms for ordinary unpunctuated text. Unfinished phrases
get up to 1504 ms. Long statements have a 960 ms local minimum. Two
successive interruptions before first audio raise the local minimum for
statements to 1152 ms until a reply produces audio. The provider can
still finalize sooner. The session log labels local requests **hybrid**.
These English heuristics can split longer pauses. A final transcript is
still required before playback.

The model can end a complete thought after 256 ms of silence and wait up
to 1536 ms for a continuation. If no decision arrives by 1856 ms of local
silence, the server requests a forced endpoint. Silero handles interruptions
independently, so you can still speak over a reply.

For Vosk and Deepgram, a speech frame resets the silence timer. The first frame boundary at or
after 700 ms of continuous non-speech ends the turn (22 frames, 704 ms).
When the latest English partial ends in a hesitation or unfinished phrase
like "and, uh", the threshold increases to 1500 ms (47 frames, 1504 ms).
The mic keeps listening after a reply, an empty transcript or the song ending. **Stop**
cancels the session without finalizing. Run `bun test`
to check endpoint timing.

## Deepgram Nova-3

Put `DEEPGRAM_API_KEY=your_key` in the ignored `voice/.env` file and start
from this directory with `bun run start`. An exported
environment variable works too. The provider is displayed before playback.
With a key, Bun sends speech, up to 320 ms of preceding microphone audio
and trailing silence to Deepgram. This may incur charges. The key stays
on the server. Remove both cloud keys and restart to use offline Vosk.
Silero still interrupts playback locally and applies the same silence
threshold. Final results can arrive later due to network latency.

## AssemblyAI

Put `ASSEMBLYAI_API_KEY=your_key` in `voice/.env`, then run
`bun run start` from this directory. AssemblyAI takes
priority over Deepgram when both keys are set. Without either key, Vosk
runs locally. Check the provider shown on the page before playback.

AssemblyAI receives speech with up to 320 ms of preceding audio and trailing
silence. Silero stops playback locally. API keys stay on the server.

## Streaming spoken replies

Set `DEEPSEEK_API_KEY` in voice/.env and run `bun run start`
from voice/. DeepSeek Flash receives transcript text and streams reply
text. With ASSEMBLYAI_API_KEY, AssemblyAI handles transcription and streams
24 kHz AI speech for each reply sentence. The default voice is aai-montgomery.
Set ASSEMBLYAI_VOICE to a supported voice ID to change it. Without AssemblyAI
the app uses Deepgram when configured, then eSpeak if installed.

The TypeScript session opens a persistent AssemblyAI TTS WebSocket on
speech onset. Each phrase uses Generate and Flush. Interruptions send
Cancel and late audio is ignored until Cancelled. If the connection
fails before a phrase produces audio the app retries over HTTP.
Set `TTS_WEBSOCKET=0` to use HTTP only. The browser starts at 40 ms
of playback buffering and adapts the next reply after gaps, up to 120 ms.

After about five seconds of voiced audio, the app can play one quiet
"Mm-hmm" during a 224 ms pause. It stops when speech resumes. Uncheck
Listening sounds to disable this. Wear headphones to avoid echo.
Cloud services may charge for usage.

DeepSeek streams text to the browser. Speech synthesis starts on sentence
boundaries, clause breaks after four opening words (six thereafter) or a
16-word limit for long phrases. The prompt asks for a 3–8 word opening.
HTTP can run two requests concurrently. WebSocket flushes are serialized. The terminal reports request TTFT separately from the
post-final wait, first TTS request, text completion and first audio bytes.

Interrupt a reply to cancel it and start a new turn without restarting
the song. DeepSeek receives recent conversation history, including generated
text you may have interrupted. Press Stop to release the mic and end the session.
If the local connection drops, the browser retries. Audio during the outage
is discarded and the new connection starts with empty conversation history.

## Project layout

| Directory | Contents |
| --- | --- |
| `src/client/` | Browser UI, microphone worklet and playback |
| `src/server/` | Express 5 and ws on Bun, conversation state, recognition and reply streaming |
| `python/` | PyTorch Silero worker and offline Vosk model loader |
| `python/legacy/` | Previous Python backend using the same browser client |
| `assets/audio/` | MP3 and sample WAV |
| `tests/` | Bun tests and Python tests under `tests/python/` |

Keep `.env` in `voice/`. Run commands from this directory.

- `bun run start` starts Express on Bun with ws handling the `/vad` upgrade.
- `bun run start:python` starts the Python fallback.
- `bun check`, `bun test` and `bun run test:python` check types and run both test suites.

## Comparing response latency

The browser keeps the last 20 turns in memory. P50 and P95 use nearest
ranks over turns with first audio. Draft reuse counts reused versus
restarted drafts with a known outcome. TTS reuse is the share of model
replies with audio that used preview speech. Interruptions before audio
are a proxy for early turn endings and can include deliberate interruptions.
 The chart estimates time
from the last detected speech frame to first reply audio arrival. It adds
the measured turn-end delay to browser event intervals for ASR finalization, first
token, phrase buffering and speech synthesis. These include transport time.
For semantic turns, **Turn end** already includes ASR finalization, so
**ASR** shows a dash. The session log identifies fallback decisions.
Audio device latency and the playback buffer are excluded. Text generation
overlaps synthesis and is shown separately. The summary compares stage
averages for turns with audio. Clear history resets the display only.

## Early DeepSeek requests

The Express backend can overlap DeepSeek startup with silence detection and ASR
finalization. It attempts up to two speculative requests per turn. A stable
revision can trigger a second attempt. The session log reports draft
attempts and cancellation reasons. The
delay is 100 ms for greetings, 120 ms for questions, 150 ms for complete
statements and 300 ms for uncertain speech. Incomplete phrases wait for
the final transcript. Timing is rounded up to a 32 ms frame. The partial
must also be stable for the shorter of the delay and 128 ms. Exact local
commands such as Hello bypass the LLM altogether.
Partial text goes to DeepSeek and discarded requests can still cost tokens.
Set `LLM_EARLY_START=0` in `voice/.env` and restart to use final transcripts only.

The first token is held until ASR confirms the text. Comparison ignores
whitespace differences, initial sentence capitalization and trailing punctuation. Resumed speech
or a revision cancels the draft. No unconfirmed text is displayed, saved
in conversation history or played.

With AssemblyAI, set `TTS_EARLY_START=1` to also synthesize one opening
phrase before confirmation. This sends draft text to TTS and discarded
requests can incur charges. The default is off. Only a matching confirmed
phrase can use the stream. The dashboard measures the remaining TTS wait.
After 100 ms of text generation, the first phrase can also flush at a
complete word boundary with at least four words available.

Compare **LLM wait** against the old browser TTFT column. It measures
ASR final to first visible token. The separate **TTFT** column measures
request initiation to first text token on the server. It can overlap
silence and ASR and is excluded from the total. **Reply path** shows
Reused, Restarted or Normal for the request that supplied the reply.

## Local replies and context

Hi, Hello, Thank you and Can you hear me use fixed text. The first use
synthesizes speech, then subsequent matches use memory-cached audio until
the Bun server restarts. The dashboard labels these Fixed and Cached.
Repeat that replays the last fully generated reply (up to three minutes)
from this session only. Stop cancels playback and keeps the mic listening.
Spoken commands such as “No, no, stop” and “Stop only” cancel the reply.
“Wait a second” and “Hmm” leave the mic listening without generating a reply.
Interrupted playback does not resume automatically.
Click the Stop button to close the microphone.

Each request includes up to three recent exchanges and a bounded recap
of the preceding three. The recap keeps short excerpts, so details from
older messages can be lost. It uses no extra model calls.

## Connection timing

Bun requests keep-alive and preconnects to speech and chat services on
session start and speech onset, at most once per origin per ten seconds.
If preconnect throws, it sends a credentials-free HEAD to the origin.
Set VOICE_WARM_CONNECTIONS=0 in .env to disable this optimization.
The terminal records time to response headers and time to the first token.
A preconnect attempt does not guarantee reuse.

Run `bun run timing` with curl installed to compare DNS, TCP, TLS and first-byte
times for two anonymous HEAD requests per origin. HTTP 401 or 404 can be
expected on the root paths. This measures transport separately from model
inference and never submits a prompt or API key.
