import asyncio

import aiohttp

from .transcription import RATE

URL = "wss://streaming.assemblyai.com/v3/ws"
OPTIONS = {
    "speech_model": "assemblyai-stt-3-7-realtime-agent",
    "mode": "manual",
    "sample_rate": str(RATE),
    "encoding": "pcm_s16le",
}


async def read_results(socket, ending, emit):
    turns = {}
    previous = ""
    async for message in socket:
        if message.type != aiohttp.WSMsgType.TEXT:
            break
        data = message.json()
        if data.get("error") or data.get("type") == "Error":
            raise ConnectionError("AssemblyAI rejected the stream")
        if data["type"] == "Termination":
            if ending.is_set():
                return previous
            break
        if data["type"] != "Turn":
            continue
        # Each update replaces the previous hypothesis for this turn.
        turns[data["turn_order"]] = data["transcript"].strip()
        text = " ".join(turns[i] for i in sorted(turns) if turns[i])
        finalized = data["end_of_turn"]
        if finalized and ending.is_set():
            return text
        if text != previous:
            await emit("partial", text)
            previous = text
    raise ConnectionError("AssemblyAI disconnected")


async def stream(key, frames, emit):
    first = await anext(frames, None)
    if first is None:
        return
    timeout = aiohttp.ClientTimeout(sock_connect=8)
    async with aiohttp.ClientSession(timeout=timeout) as client:
        async with client.ws_connect(URL, headers={"Authorization": key}, params=OPTIONS) as socket:
            ending = asyncio.Event()
            try:
                async with asyncio.TaskGroup() as tasks:
                    results = tasks.create_task(read_results(socket, ending, emit))
                    # Combine 32 ms frames into packets of at least 64 ms.
                    pending = bytearray(first[0])
                    async for pcm, ended in frames:
                        pending.extend(pcm)
                        if len(pending) >= RATE * 2 * 64 // 1000 or ended:
                            if ended:
                                pending.extend(bytes(max(0, RATE * 2 * 64 // 1000 - len(pending))))
                            await socket.send_bytes(bytes(pending))
                            pending.clear()
                        if ended:
                            ending.set()
                            await socket.send_json({"type": "ForceEndpoint"})
                            text = await asyncio.wait_for(results, 8)
                            await emit("final", text)
                            return
                    results.cancel()
            finally:
                if not socket.closed:
                    await socket.send_json({"type": "Terminate"})
