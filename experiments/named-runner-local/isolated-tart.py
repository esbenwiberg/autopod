"""Replace this process with Tart: the supervisor must own the VM process handle."""

import os
import socket
import sys

binary, *args = sys.argv[1:]
link, sink = socket.socketpair(socket.AF_UNIX, socket.SOCK_DGRAM)
# Keep the unserviced peer alive, but do not bind, listen, or forward anywhere.
# exec preserves PID: killing the supervised child cannot orphan a VM launcher.
link.set_inheritable(True)
sink.set_inheritable(True)
os.execv(binary, [binary, 'run', '--net-fd', str(link.fileno()), *args])
