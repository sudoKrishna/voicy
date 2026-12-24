import asyncio

import aiohttp

from .transcription import RATE

URL = "wss://api.deepgram.com/v1/listen"
OPTIONS = {
    "model": "nova-3", "language": "en", "encoding": "linear16",
    "sample_rate": str(RATE), "channels": "1", "interim_results": "true",
    "endpointing": "false", "smart_format": "true",
}


async def read_results(socket, emit):
    segments = []
    previous = ""
    async for message in socket:
        if message.type != aiohttp.WSMsgType.TEXT:
            break
        data = message.json()
        if data["type"] == "Metadata":
            return " ".join(segments)
        if data["type"] == "Error":
            break
        if data["type"] != "Results":
            continue
        part = data["channel"]["alternatives"][0]["transcript"].strip()
        text = " ".join(filter(None, [*segments, part]))
        if data["is_final"] and part:
            segments.append(part)
        if text != previous:
            await emit("partial", text)
            previous = text
    raise ConnectionError("Deepgram closed before finalizing")


async def stream(key, frames, emit):
    # Wait for speech before opening the network connection.
    first = await anext(frames, None)
    if first is None:
        return
    headers = {"Authorization": f"Token {key}"}
    timeout = aiohttp.ClientTimeout(sock_connect=8)
    async with aiohttp.ClientSession(timeout=timeout) as client:
        async with client.ws_connect(URL, headers=headers, params=OPTIONS) as socket:
            async with asyncio.TaskGroup() as tasks:
                results = tasks.create_task(read_results(socket, emit))
                await socket.send_bytes(first[0])
                async for pcm, ended in frames:
                    await socket.send_bytes(pcm)
                    if ended:
                        await socket.send_json({"type": "CloseStream"})
                        text = await asyncio.wait_for(results, 10)
                        await emit("final", text)
                        return
                results.cancel()
