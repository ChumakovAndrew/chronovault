"""Linux renameat2 bridge. Directory descriptors and the archive lock are inherited."""
import ctypes
import os
import stat
import sys


rename = ctypes.CDLL(None, use_errno=True).renameat2
rename.argtypes = (ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint)
rename.restype = ctypes.c_int
RENAME_NOREPLACE = 1

if sys.argv[1:] == ["--check"]:
    sys.exit(0)

source, target = map(os.fsencode, sys.argv[1:3])
if any(name in (b"", b".", b"..") or b"/" in name for name in (source, target)):
    sys.exit("Invalid relocation name")

current = os.stat(source, dir_fd=3, follow_symlinks=False)
identity = (current.st_dev, current.st_ino, current.st_size, current.st_mtime_ns, current.st_ctime_ns)
if not stat.S_ISREG(current.st_mode) or current.st_nlink != 1 or identity != tuple(map(int, sys.argv[3:])):
    sys.exit("Relocation source changed")

if rename(3, source, 4, target, RENAME_NOREPLACE) != 0:
    error = ctypes.get_errno()
    sys.exit(os.strerror(error))
