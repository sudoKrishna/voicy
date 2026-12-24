import hashlib
import tempfile
import urllib.request
import zipfile
from pathlib import Path

from vosk import Model, SetLogLevel

NAME = "vosk-model-small-en-us-0.15"
SHA256 = "30f26242c4eb449f948e42cb302dd7a686cb29a3423a8367f99ff41780942498"


def load_asr():
    folder = Path(__file__).resolve().parents[1] / ".models"
    target = folder / NAME
    if not target.exists():
        print("Downloading English speech model (40 MB)…", flush=True)
        folder.mkdir(exist_ok=True)
        with tempfile.TemporaryDirectory(dir=folder) as tmp:
            archive = Path(tmp) / "model.zip"
            urllib.request.urlretrieve(f"https://alphacephei.com/vosk/models/{NAME}.zip", archive)
            with archive.open("rb") as stream:
                if hashlib.file_digest(stream, "sha256").hexdigest() != SHA256:
                    raise ValueError("Unexpected Vosk model checksum")
            with zipfile.ZipFile(archive) as data:
                data.extractall(tmp)
            (Path(tmp) / NAME).rename(target)
    SetLogLevel(-1)
    return Model(str(target))
