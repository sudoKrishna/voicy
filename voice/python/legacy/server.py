import aiohttp
import os
import base64
import time
from contextlib import suppress
from . import pipeline
from . import assemblyai_stream
from . import deepgram_stream
import asyncio
import copy
import errno
import socket
import sys
import subprocess
from pathlib import Path

import torch
from aiohttp import web
from .transcription import Turn, Endpoint, FRAME
from ..asr_model import load_asr
from silero_vad import load_silero_vad

CHAT_KEY = os.getenv("DEEPSEEK_API_KEY", "").strip()
ASSEMBLY_KEY = os.getenv("ASSEMBLYAI_API_KEY", "").strip()
SPEECH_KEY = ASSEMBLY_KEY or os.getenv("DEEPGRAM_API_KEY", "").strip()
REPLIES = bool(CHAT_KEY and (SPEECH_KEY or pipeline.ESPEAK))
KEY = ASSEMBLY_KEY
if KEY:
    provider, stream = "AssemblyAI", assemblyai_stream.stream
else:
    KEY = SPEECH_KEY
    provider, stream = "Deepgram", deepgram_stream.stream
ROOT = Path(__file__).resolve().parents[2]
CLIENT = ROOT / "src" / "client"
torch.set_num_threads(1)
model = load_silero_vad(onnx=False)
routes = web.RouteTableDef()


@routes.get("/")
async def index(request):
    page = (CLIENT / "index.html").read_text(encoding="utf-8")
    notice = (f"{provider} · Speech and up to 320 ms of preceding audio go to {provider}."
                if KEY else "Vosk · Local transcription.")
    if REPLIES:
        notice += " DeepSeek receives the transcript."
        notice += (f" {provider} generates the AI voice from the reply." if SPEECH_KEY
                   else " Local eSpeak generates the AI voice.")
        notice += " Speak to interrupt it."
    else:
        missing = [name for name, key in (("DEEPSEEK_API_KEY", CHAT_KEY), ("ASSEMBLYAI_API_KEY", SPEECH_KEY or pipeline.ESPEAK)) if not key]
        notice += " Transcription only · set " + " and ".join(missing) + " for spoken replies."
    return web.Response(text=page.replace("{{provider}}", notice), content_type="text/html", headers={"Cache-Control": "no-store"})


@routes.get("/response.mp3")
async def response(request):
    return web.FileResponse(ROOT / "assets" / "audio" / "Rihanna - Diamonds.mp3")


@routes.get("/capture.js")
@routes.get("/client.js")
async def browser_script(request):
    return web.Response(body=scripts[request.path], content_type="text/javascript")


@routes.get("/vad")
async def detect(request):
    if request.host != f"127.0.0.1:{request.transport.get_extra_info('sockname')[1]}" or request.headers.get("Origin") != f"http://{request.host}":
        raise web.HTTPForbidden()
    ws = web.WebSocketResponse(max_msg_size=FRAME * 4, heartbeat=20)
    await ws.prepare(request)
    ws["cues"] = request.query.get("cues") != "off"

    transcript = ""

    async def emit(kind, text):
        nonlocal transcript
        if kind == "partial":
            endpoint.observe(text)
        if kind == "final":
            transcript = text.strip()
        if kind == "delta":
            print(text, end="", flush=True)
        elif kind == "tts_start":
            pass
        elif kind == "done":
            print("Reply sent · mic still listening", flush=True)
        else:
            print("" if kind == "text_done" else f"{kind}: {text}", flush=True)
        await ws.send_json({"type": kind, "text": text, "reply": bool(REPLIES and transcript), "rate": 24000 if SPEECH_KEY else 22050})

    history = []
    generation = None
    try:
        await ws.send_str("ready")
        print("Session open · mic listening", flush=True)
        while not ws.closed:
            transcript = ""
            endpoint = Endpoint() if KEY else await asyncio.to_thread(Turn, asr)
            frames = capture_frames(ws, endpoint, generation)
            if KEY:
                try:
                    await stream(KEY, frames, emit)
                except Exception as exc:
                    cause = exc.exceptions[0] if isinstance(exc, ExceptionGroup) else exc
                    print("ASR failure", type(cause).__name__, flush=True)
                    if not ws.closed:
                        await emit("error", f"{provider} failed. Check your API key, connection and credits.")
                    await frames.aclose()
                    continue
            else:
                async for kind, text in frames:
                    await emit(kind, text)
            if ws.closed:
                break
            if not transcript or not REPLIES:
                continue
            del history[:-9]
            history.append({"role": "user", "content": transcript})
            generation = asyncio.create_task(respond(ws, history, emit))
    finally:
        await cancel(generation)
        print("Session closed", flush=True)
    return ws


async def cancel(task):
    if task:
        task.cancel()
        with suppress(asyncio.CancelledError):
            await task


async def respond(ws, history, emit):
    answer = []
    started = time.perf_counter()
    marks = {}

    def mark(label):
        if label not in marks:
            marks[label] = round((time.perf_counter() - started) * 1000)

    async def send_audio(packet):
        mark("First PCM")
        await ws.send_bytes(packet)


    async def record(kind, text):
        if kind == "delta":
            mark("TTFT")
            answer.append(text)
        elif kind == "tts_start":
            mark("TTS start")
        elif kind == "text_done":
            mark("Text complete")
        await emit(kind, text)

    try:
        await pipeline.reply(CHAT_KEY, SPEECH_KEY, history[-10:], record, send_audio,
                             assembly=bool(ASSEMBLY_KEY))
        print("From LLM request · " + " · ".join(f"{k} {v} ms" for k, v in marks.items()), flush=True)
        await emit("done", "")
    except ExceptionGroup as error:
        if not ws.closed:
            cause = error.exceptions[0]
            status = getattr(cause, "status", "stream error")
            service = cause.request_info.url.host if hasattr(cause, "request_info") else "Voice pipeline"
            await emit("error", f"{service} response failed ({status}). Check the key, quota and connection.")
    finally:
        if answer:
            history.append({"role": "assistant", "content": "".join(answer)})


ACK = "Mm-hmm."
clips = {}


async def prepare_cue(phrase):
    try:
        if phrase not in clips:
            audio = asyncio.Queue()
            async with aiohttp.ClientSession(headers={"Authorization": ASSEMBLY_KEY},
                                             timeout=aiohttp.ClientTimeout(total=3)) as client:
                await pipeline.synthesize(client, phrase, audio, assembly=True)
            packets = []
            while (packet := await audio.get()) is not None:
                packets.append(packet)
            clips[phrase] = base64.b64encode(b"".join(packets)).decode()
        return clips[phrase]
    except (aiohttp.ClientError, TimeoutError, RuntimeError) as error:
        print("Skipped listening cue", type(error).__name__, getattr(error,"status", ""), flush=True)


async def capture_frames(ws, endpoint, generation):
    # Each connection needs its own recurrent state.
    session = copy.deepcopy(model)
    session.reset_states()

    cue = None
    voiced = 0
    sent_cue = False
    cues_enabled = ws["cues"]
    try:
        async for message in ws:
            if message.type == web.WSMsgType.TEXT and message.data in ("cues:on", "cues:off"):
                cues_enabled = ws["cues"] = message.data == "cues:on"
                continue
            if message.type == web.WSMsgType.TEXT and message.data == "played":
                print("Playback finished · listening for your next turn", flush=True)
                continue
            if message.type != web.WSMsgType.BINARY or len(message.data) != FRAME * 4:
                break
            frame = torch.frombuffer(bytearray(message.data), dtype=torch.float32)
            with torch.inference_mode():
                probability = session(frame, 16000).item()
            speech = probability >= 0.5
            if speech and not endpoint.started:
                if generation:
                    generation.cancel()
                await ws.send_str("speech")
                await cancel(generation)
            if speech:
                voiced += 1
                if sent_cue and endpoint.quiet_samples:
                    await ws.send_json({"type": "cue_stop"})
                    sent_cue = False
                if ASSEMBLY_KEY and cues_enabled and voiced >= 100 and cue is None:
                    cue = asyncio.create_task(prepare_cue(ACK))
            elif (cues_enabled and voiced >= 156 and endpoint.quiet_samples == 6 * FRAME
                  and cue and cue.done() and cue.result()):
                # One soft acknowledgment at a short pause, never on a speech frame.
                await ws.send_json({"type": "ack", "audio": cue.result()})
                sent_cue = True
                cue = None
                cues_enabled = False
            pcm = (frame.clamp(-1, 1) * 32767).short().numpy().tobytes()
            if KEY:
                update = endpoint.feed(pcm, speech)
            else:
                update = await asyncio.to_thread(endpoint.feed, pcm, speech)
            if update:
                if endpoint.ended:
                    await cancel(cue)
                    await ws.send_json({"type": "endpoint", "text": str(endpoint.quiet_samples // 16)})
                yield update
                if endpoint.ended:
                    return
    finally:
        await cancel(cue)


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    asr = None if KEY else load_asr()
    scripts = {
        f"/{name}.js": subprocess.check_output(["bun", "build", str(CLIENT / f"{name}.ts"), "--target=browser"])
        for name in ("client", "capture")
    }
    app = web.Application()
    app.add_routes(routes)
    sock = socket.socket()
    sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    try:
        sock.bind(("127.0.0.1", 3000))
    except OSError as error:
        if error.errno != errno.EADDRINUSE:
            raise
        sock.bind(("127.0.0.1", 0))
    sock.listen()
    print(f"Open http://127.0.0.1:{sock.getsockname()[1]}/", flush=True)
    web.run_app(app, sock=sock, print=None)
