"""Stream text and synthesize up to two sentences ahead, playing in order."""
import asyncio
import json
import re
import os
import shutil
import io
import wave

import aiohttp

ESPEAK = shutil.which("espeak")
ASSEMBLY = "https://tts.us.assemblyai.com/v1/speech"
VOICE = os.getenv("ASSEMBLYAI_VOICE", "aai-montgomery")
CHAT = "https://api.deepseek.com/chat/completions"
SPEAK = "https://api.deepgram.com/v1/speak"


async def tokens(client, transcript):
    body = {
        "model": "deepseek-flash",
        "messages": [
            {"role": "system", "content": "Start with a short, direct spoken sentence. Avoid filler openings like Ah, Uh, or Hmm. Keep the rest conversational and concise. No markdown."},
            *([{"role": "user", "content": transcript}] if isinstance(transcript, str) else transcript),
        ],
        "thinking": {"type": "disabled"},
        "stream": True,
        "max_tokens": 300,
    }
    async with client.post(CHAT, json=body) as response:
        response.raise_for_status()
        async for line in response.content:
            if not line.startswith(b"data:"):
                continue
            payload = line[5:].strip()
            if payload == b"[DONE]":
                return
            event = json.loads(payload)
            if "error" in event:
                raise RuntimeError("DeepSeek stream failed")
            for choice in event.get("choices", []):
                text = choice.get("delta", {}).get("content")
                if text:
                    yield text
        raise RuntimeError("Text stream ended early")


def speech_boundary(text):
    # Prefer sentence/clause breaks. Bound the wait for unpunctuated text.
    words = list(re.finditer(r"\S+", text))
    for i, word in enumerate(words, 1):
        value = word.group().rstrip("\"'”’)")
        if value.endswith(("!", "?")):
            return word.end()
        if value.endswith(".") and value.lower() not in {"mr.", "mrs.", "dr.", "e.g.", "i.e."}:
            if not (value[:-1].isdigit() and word.end() == len(text)):
                return word.end()
        if i >= 6 and value.endswith((",", ";", ":", "—")):
            return word.end()
        if i == 16 and word.end() < len(text):
            return word.end()
    return text.find("\n") + 1


async def sentences(deltas, emit):
    pending = ""
    async for delta in deltas:
        await emit("delta", delta)
        pending += delta
        while pending:
            boundary = speech_boundary(pending)
            if not boundary:
                break
            sentence = pending[:boundary].strip()
            pending = pending[boundary:]
            if sentence:
                yield sentence
    await emit("text_done", "")
    if pending.strip():
        yield pending.strip()


async def synthesize(client, sentence, audio, assembly=False):
    if client is None:
        # eSpeak writes a streaming WAV header followed by 22.05 kHz mono PCM.
        process = await asyncio.create_subprocess_exec(
            ESPEAK, "--stdout", "--stdin", stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE,
        )
        try:
            process.stdin.write(sentence.encode("utf-8"))
            process.stdin.close()
            header = await process.stdout.readexactly(44)
            with wave.open(io.BytesIO(header)) as wav:
                if (wav.getframerate(), wav.getnchannels(), wav.getsampwidth()) != (22050, 1, 2):
                    raise RuntimeError("Unexpected eSpeak output format")
            while packet := await process.stdout.read(4410):
                if len(packet) % 2:
                    packet += await process.stdout.readexactly(1)
                await audio.put(packet)
            if await process.wait():
                raise RuntimeError("eSpeak failed")
        finally:
            if process.returncode is None:
                process.kill()
                await process.communicate()
        await audio.put(None)
        return
    if assembly:
        body = {"text": sentence, "voice_id": VOICE, "container": "raw",
                "encoding": "pcm_s16le", "sample_rate": 24000, "stream": True}
        request = client.post(ASSEMBLY, json=body)
    else:
        params = {"model": "aura-2-thalia-en", "encoding": "linear16",
                  "container": "none", "sample_rate": "24000"}
        request = client.post(SPEAK, params=params, json={"text": sentence})
    async with request as response:
        response.raise_for_status()
        # Network packet boundaries can split a signed 16-bit sample.
        tail = b""
        async for packet in response.content.iter_chunked(4800):
            data = tail + packet
            size = len(data) & ~1
            if size:
                await audio.put(data[:size])
            tail = data[size:]
        if tail:
            raise RuntimeError("Truncated PCM sample")
    await audio.put(None)


async def reply(chat_key, speech_key, transcript, emit, send_audio, assembly=False):
    chat_headers = {"Authorization": f"Bearer {chat_key}"}
    speech_headers = {"Authorization": speech_key if assembly else f"Token {speech_key}"}
    timeout = aiohttp.ClientTimeout(total=90, sock_read=30)
    async with (
        aiohttp.ClientSession(headers=chat_headers, timeout=timeout) as chat,
        aiohttp.ClientSession(headers=speech_headers, timeout=timeout) as speech,
    ):
        async with asyncio.TaskGroup() as tasks:
            ordered = asyncio.Queue()
            slots = asyncio.Semaphore(2)

            async def produce():
                async for sentence in sentences(tokens(chat, transcript), emit):
                    await slots.acquire()
                    await emit("tts_start", sentence)
                    audio = asyncio.Queue(maxsize=32)
                    await ordered.put(audio)
                    tasks.create_task(synthesize(speech if speech_key else None, sentence, audio, assembly))
                await ordered.put(None)

            tasks.create_task(produce())
            while (audio := await ordered.get()) is not None:
                while (packet := await audio.get()) is not None:
                    await send_audio(packet)
                slots.release()
