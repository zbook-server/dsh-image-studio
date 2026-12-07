#!/usr/bin/env python3
"""Remove the background of one image for dsh-image-studio.

Shipped in the plugin's tarball (server/rembg.py) and run by its ScriptRunner
(src/converter.ts) with the dsh image's /opt/rembg Python under upstream's
Landlock sandbox, with no Workspace granted (its private folder is the only
writable place):

    python3 -I -c PRELUDE <max address space> rembg.py < IMAGE

stdin            a PNG or JPEG image; this process never gets a path
stdout           the cut-out as an RGBA PNG: the EXIF orientation applied, the
                 background transparent
stderr           on failure, one line: "<exception class>: <first line of its message>"
environment      U2NET_HOME names the directory rembg 2.0.85 keeps its models in;
                 the u2net model is at $U2NET_HOME/models/u2net/u2net.onnx, put
                 there by the image build, so a run never downloads anything.
                 $U2NET_HOME/numba-cache, also from the build, holds numba's
                 compiled pymatting functions. TMPDIR is the run's private
                 writable folder; the numba cache is copied under it
exit             0 cut out; 2 the bytes are not a PNG or JPEG image rembg can
                 read; 3 the converter itself cannot work (arguments given, no
                 TMPDIR, the model file missing, rembg failing to import or to
                 load the model, or inference failing); a MemoryError is not
                 caught here, so the runner's memory limit reports it (exit 4)
"""

import io
import os
import shutil
import sys

USAGE = "usage: rembg.py < IMAGE (no arguments; U2NET_HOME and TMPDIR come from the environment)"

MODEL = "u2net"


def first_line(error: BaseException) -> str:
    """The exception's class and the first non-empty line of its message."""
    lines = [line.strip() for line in str(error).splitlines() if line.strip()]
    return f"{type(error).__name__}: {lines[0] if lines else 'no message'}"


def start():
    """The rembg module and its u2net session; a failure means the converter cannot work."""
    home = os.environ["U2NET_HOME"]
    # numba compiles pymatting's functions on import (about 25 s) and needs a writable cache; TMPDIR is this run's
    # only writable folder, so the cache the image build warmed is copied there first. Without that copy the
    # import still works, only slowly. NUMBA_CACHE_DIR must be set before rembg is imported.
    cache = os.path.join(os.environ["TMPDIR"], "numba")
    seed = os.path.join(home, "numba-cache")
    if os.path.isdir(seed):
        shutil.copytree(seed, cache)
    os.environ["NUMBA_CACHE_DIR"] = cache
    model = os.path.join(home, "models", MODEL, f"{MODEL}.onnx")
    if not os.path.isfile(model) or os.path.getsize(model) == 0:
        raise FileNotFoundError(f"the {MODEL} model file is missing from U2NET_HOME")
    import rembg

    return rembg, rembg.new_session(MODEL)


def decode(data: bytes):
    """The decoded PNG or JPEG image."""
    from PIL import Image

    image = Image.open(io.BytesIO(data), formats=["PNG", "JPEG"])
    image.load()
    return image


def main(argv: list[str]) -> int:
    if argv:
        print(USAGE, file=sys.stderr)
        return 3
    data = sys.stdin.buffer.read()
    try:
        rembg, session = start()
    except MemoryError:
        raise
    except Exception as error:  # noqa: BLE001 - any start-up failure means the converter cannot work
        print(first_line(error), file=sys.stderr)
        return 3
    try:
        image = decode(data)
    except MemoryError:
        raise
    except Exception as error:  # noqa: BLE001 - every unreadable image becomes one line
        print(first_line(error), file=sys.stderr)
        return 2
    try:
        cutout = rembg.remove(image, session=session).convert("RGBA")
        out = io.BytesIO()
        cutout.save(out, "PNG")
    except MemoryError:
        raise
    except Exception as error:  # noqa: BLE001 - a decoded image that inference rejects is a converter failure
        print(first_line(error), file=sys.stderr)
        return 3
    sys.stdout.buffer.write(out.getvalue())
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
