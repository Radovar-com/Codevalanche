"""Makes the natural voice that ships inside the installer.

    python make-natural-voice-bundle.py <downloaded model folder> <speaker model> <output folder>
    python make-natural-voice-bundle.py --speaker-only <speaker model> <output file>

<downloaded model folder> is Supertonic 3 as the app downloads it (the folder
holding onnx/, voice_styles/, vad/ and the two licence files; on a computer
with the voice installed it is
%APPDATA%\\creator-desktop\\codevalanche-natural-voices\\<revision>).

The four model graphs are rewritten with every number stored on 16 bits
instead of 32; everything else is copied as it is. The result is 203 MB
instead of 401 MB and, with the same noise, sounds like the original
(correlation 0.997 to 0.9996, measured 11 Nov 2026 on the app's own engine).

<speaker model> is voxceleb_CAM++.onnx, 29,292,449 bytes, as WeSpeaker
publishes it (https://huggingface.co/Wespeaker/wespeaker-voxceleb-campplus,
revision acf623ad8ca746e50baa432255cf8fc57c669c45; SHA-256 b5081049...461efad).
It is what voice mode tells the person's voice from other voices with. It goes
through the same rewrite to 16 bits (15 MB instead of 29; its answers match the
original's to five decimals) and lands in speaker/campplus.onnx, with the
licence note of public/licenses/wespeaker-campplus.txt beside the others as
SPEAKER-LICENSE.txt.

The output is the same bytes on every run with these versions, which is what
lets the app pin each file's SHA-256 (voice/catalog.json "bundle",
codevalanche-voice/src/synthesis.rs PINS_BUNDLED and speaker.rs MODEL_SHA256):

    onnx==1.23.2  onnxconverter-common==1.16.0  onnxruntime==1.31.1  numpy==2.5.4
    (Python 3.12)

scripts/prepare-codevalanche-natural-voice-package.mjs checks the output
against those pins before a build may ship it.
"""
import hashlib
import os
import shutil
import sys
import warnings

import onnx
import onnxruntime
from onnx import TensorProto
from onnxconverter_common import float16

warnings.filterwarnings("ignore")
MODELS = ["duration_predictor.onnx", "text_encoder.onnx", "vector_estimator.onnx", "vocoder.onnx"]
SPEAKER_SHA256 = "b50810498b5bcf5773d086f6993d344476bd0c88b566a41e8d801aaf8461efad"
SPEAKER_NOTICE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "public", "licenses", "wespeaker-campplus.txt")


def check_speaker(speaker: str) -> None:
    if hashlib.sha256(open(speaker, "rb").read()).hexdigest() != SPEAKER_SHA256:
        raise SystemExit(f"{speaker} is not the pinned voxceleb_CAM++.onnx")


def rewrite(source: str, path: str) -> None:
    """Writes the model `source` to `path` with its numbers on 16 bits."""
    original = onnx.load(source)
    own_casts = {node.name for node in original.graph.node if node.op_type == "Cast"}
    # The engine reads and writes 32-bit numbers: the graph's inputs and outputs keep their type.
    model = float16.convert_float_to_float16(original, keep_io_types=True)
    # The graph's OWN casts to 32-bit follow the rest to 16 (the converter leaves them behind, and the graph
    # then does not load); the casts the converter added at the inputs and outputs stay.
    for node in model.graph.node:
        if node.op_type == "Cast" and node.name in own_casts:
            for attribute in node.attribute:
                if attribute.name == "to" and attribute.i == TensorProto.FLOAT:
                    attribute.i = TensorProto.FLOAT16
    onnx.save(model, path)
    onnxruntime.InferenceSession(path, providers=["CPUExecutionProvider"])  # it must load


def main(source: str, speaker: str, output: str) -> None:
    if os.path.exists(output):
        raise SystemExit(f"{output} already exists: name a new folder")
    check_speaker(speaker)
    shutil.copytree(source, output, ignore=shutil.ignore_patterns("receipt.json", ".staging"))
    os.makedirs(os.path.join(output, "speaker"))
    with open(SPEAKER_NOTICE, "rb") as notice, open(os.path.join(output, "SPEAKER-LICENSE.txt"), "wb") as copy:
        copy.write(notice.read().replace(b"\r\n", b"\n"))  # the same bytes whatever the checkout's line ends
    for name in MODELS:
        rewrite(os.path.join(source, "onnx", name), os.path.join(output, "onnx", name))
    rewrite(speaker, os.path.join(output, "speaker", "campplus.onnx"))
    for directory, _, names in sorted(os.walk(output)):
        for name in sorted(names):
            path = os.path.join(directory, name)
            digest = hashlib.sha256(open(path, "rb").read()).hexdigest()
            print(digest, os.path.getsize(path), os.path.relpath(path, output).replace("\\", "/"))


if __name__ == "__main__":
    if len(sys.argv) != 4:
        raise SystemExit(__doc__)
    if sys.argv[1] == "--speaker-only":
        check_speaker(sys.argv[2])
        rewrite(sys.argv[2], sys.argv[3])
    else:
        main(sys.argv[1], sys.argv[2], sys.argv[3])
