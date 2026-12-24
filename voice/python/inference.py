"""Binary requests use a command byte and uint16 LE size.
Responses use a channel byte and uint32 LE size. Both channels preserve order.
"""
import contextlib
import json
import struct
import sys
import time
from concurrent.futures import ThreadPoolExecutor

import torch
from silero_vad import load_silero_vad

torch.set_num_threads(1)
vad = load_silero_vad(onnx=False)
offline = "--offline" in sys.argv
if offline:
    from vosk import KaldiRecognizer
    from .asr_model import load_asr

    with contextlib.redirect_stdout(sys.stderr):
        model = load_asr()
    recognizer = KaldiRecognizer(model, 16000)
    # Keep slow offline decoding off the microphone inference path.
    decoder = ThreadPoolExecutor(max_workers=1)


def send(data, channel=b"V"):
    # A single write on the synchronized binary stream keeps packets intact.
    sys.stdout.buffer.write(struct.pack("<cI", channel, len(data)) + data)
    sys.stdout.buffer.flush()


def recognize(pcm):
    try:
        if pcm is None:
            result = recognizer.FinalResult()
            recognizer.Reset()
        elif recognizer.AcceptWaveform(pcm):
            result = json.dumps({"segment": json.loads(recognizer.Result())["text"]})
        else:
            result = recognizer.PartialResult()
        send(result.encode(), b"A")
    except Exception:
        send(b'{"error":"Offline recognition failed"}', b"A")


with torch.inference_mode():
    # Run the first calls, including TorchScript specialization, off the mic path.
    for _ in range(5):
        vad(torch.zeros(512), 16000)
    vad.reset_states()
    send(b"ready")
    samples = bytearray(2048)
    frame = torch.frombuffer(samples, dtype=torch.float32)
    source = sys.stdin.buffer
    while header := source.read(3):
        command, size = struct.unpack("<cH", header)
        if command == b"V":
            if size != len(samples) or source.readinto(samples) != size:
                raise ValueError("Invalid 512-sample frame")
            started = time.perf_counter_ns()
            score = vad(frame, 16000).item()
            send(struct.pack("<ff", score, (time.perf_counter_ns() - started) / 1e6))
        elif command == b"A" and offline:
            decoder.submit(recognize, source.read(size))
        elif command == b"E" and offline and not size:
            decoder.submit(recognize, None)
        elif command == b"R" and not size:
            vad.reset_states()
            samples[:] = bytes(len(samples))
            if offline:
                # A queue barrier prevents old audio from reaching a new session.
                recognizer = decoder.submit(KaldiRecognizer, model, 16000).result()
            send(b"ready")
        else:
            raise ValueError("Invalid inference command")
