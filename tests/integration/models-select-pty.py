"""Drive a real raw-mode terminal, checking echo and canonical mode after exit."""
import errno
import fcntl
import json
import os
import pty
import select
import struct
import subprocess
import sys
import termios
import time

steps = json.loads(sys.argv[1])
rows, cols = json.loads(sys.argv[2])
master, slave = pty.openpty()
fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))
before = termios.tcgetattr(slave)
process = subprocess.Popen(sys.argv[3:], stdin=slave, stdout=slave, stderr=slave)
pending = b""
deadline = time.monotonic() + 10
try:
    while True:
        ready = select.select([master], [], [], 0.1)[0]
        if ready:
            try:
                chunk = os.read(master, 16384)
            except OSError as err:
                if err.errno != errno.EIO:
                    raise
                chunk = b""
            sys.stdout.buffer.write(chunk)
            sys.stdout.buffer.flush()
            pending += chunk
            if steps and steps[0][0].encode() in pending:
                marker, keys, *edits = steps.pop(0)
                for path in edits:
                    with open(path, "a", encoding="utf-8") as file:
                        file.write("# concurrent edit\n")
                pending = b""
                os.write(master, keys.encode())
        elif process.poll() is not None:
            break
        if time.monotonic() > deadline:
            raise TimeoutError("No response to terminal input")
    assert not steps, "Terminal exited before the expected prompt"
    assert termios.tcgetattr(slave) == before, "Terminal mode not restored"
    print("Terminal restored")
    sys.exit(process.returncode)
finally:
    if process.poll() is None:
        process.kill()
        process.wait()
    os.close(slave)
    os.close(master)
