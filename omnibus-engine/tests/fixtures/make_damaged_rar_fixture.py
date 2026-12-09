#!/usr/bin/env python3
"""Regenerate damaged_extra.cbr, the converter's "damaged but every page came out" fixture.

  damaged_extra.cbr   01.png, 02.png, 10.png (the reader_pages.cbr pages, verbatim) + notes.txt,
                      all stored (-m0); one byte of notes.txt's data is flipped afterwards, so its
                      checksum fails.

unrar then lists all four entries, extracts the three pages intact and exits non-zero ("checksum
error" on notes.txt): the case where a conversion succeeds on a RAR that unrar calls damaged, and
the original must be kept (beta.028), never deleted.

Requires WinRAR's `rar` (to create a RAR5) and `unrar` on PATH, or pass rar's path as the first
argument. Run from anywhere:

    python omnibus-engine/tests/fixtures/make_damaged_rar_fixture.py ["C:/Program Files/WinRAR/Rar.exe"]
"""
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
NOTE = b"This entry's checksum is broken on purpose: unrar exits non-zero, every page still extracts.\n"


def main() -> None:
    rar = sys.argv[1] if len(sys.argv) > 1 else "rar"
    out = HERE / "damaged_extra.cbr"
    with tempfile.TemporaryDirectory() as tmp:
        work = Path(tmp)
        src = work / "src"
        src.mkdir()
        subprocess.run(["unrar", "x", "-y", "-idq", str(HERE / "reader_pages.cbr"), f"{src}/"], check=True)
        (src / "notes.txt").write_bytes(NOTE)
        archive = work / "damaged_extra.cbr"
        names = ["01.png", "02.png", "10.png", "notes.txt"]
        subprocess.run([rar, "a", "-m0", "-ma5", "-idq", str(archive), *names], cwd=src, check=True)
        data = bytearray(archive.read_bytes())
        at = data.find(NOTE)
        assert at >= 0 and data.find(NOTE, at + 1) < 0, "notes.txt must be stored exactly once"
        data[at + 5] ^= 0x20  # "entry" -> "enTry": the stored size is unchanged, its CRC32 is not
        archive.write_bytes(bytes(data))
        shutil.copyfile(archive, out)
    print(f"wrote {out} ({out.stat().st_size} bytes)")


if __name__ == "__main__":
    main()
