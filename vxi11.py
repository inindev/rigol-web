"""Minimal VXI-11 client (SCPI over ONC RPC), standard library only."""
import itertools
import select
import socket
import struct

PORTMAP, CORE = (100000, 2), (0x0607AF, 1)
CREATE_LINK, DEVICE_WRITE, DEVICE_READ, DEVICE_CLEAR, DESTROY_LINK = 10, 11, 12, 15, 23
END_FLAG = 8          # device_write: this is the last piece of the message
REASON_END = 4        # device_read: the instrument has sent everything


class VxiError(Exception):
    """The instrument reported an error. The connection is still usable."""


class LostReply(VxiError):
    """The answer went to another client. Call clear() before the next query."""


class _Rpc:
    def __init__(self, host, port, prog, timeout):
        self.prog, self.xid = prog, itertools.count(1)
        self.sock = socket.create_connection((host, port), timeout)
        self.sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)

    def _exact(self, n):
        out = bytearray()
        while len(out) < n:
            part = self.sock.recv(min(1 << 18, n - len(out)))
            if not part:
                raise ConnectionError("the scope closed the connection")
            out += part
        return bytes(out)

    def call(self, proc, args, timeout, on_stall=None):
        self.sock.settimeout(timeout)
        xid = next(self.xid)
        msg = struct.pack(">10I", xid, 0, 2, *self.prog, proc, 0, 0, 0, 0) + args
        self.sock.sendall(struct.pack(">I", 0x80000000 | len(msg)) + msg)
        if on_stall and not select.select([self.sock], [], [], timeout)[0]:
            on_stall()
        while True:
            reply, last = b"", False
            while not last:
                head, = struct.unpack(">I", self._exact(4))
                last = bool(head & 0x80000000)
                reply += self._exact(head & 0x7FFFFFFF)
            rxid, _, denied, _, vlen = struct.unpack_from(">5I", reply)
            if rxid != xid:
                continue
            at = 20 + (vlen + 3) // 4 * 4
            if denied or struct.unpack_from(">I", reply, at)[0]:
                raise ConnectionError("the scope refused a VXI-11 call")
            return reply[at + 4:]


def _opaque(b):
    return struct.pack(">I", len(b)) + b + b"\0" * (-len(b) % 4)


class Instrument:
    def __init__(self, host, timeout=3.0):
        self.host, self.timeout = host, timeout
        pm = _Rpc(host, 111, PORTMAP, timeout)
        try:
            port, = struct.unpack(">I", pm.call(3, struct.pack(">4I", *CORE, 6, 0), timeout))
        finally:
            pm.sock.close()
        if not port:
            raise ConnectionError("the scope does not offer VXI-11")
        self.rpc = _Rpc(host, port, CORE, timeout)
        r = self.rpc.call(CREATE_LINK, struct.pack(">3I", 1, 0, 0) + _opaque(b"inst0"), timeout)
        err, self.link, _, self.maxrecv = struct.unpack(">4I", r[:16])
        if err:
            raise ConnectionError(f"VXI-11 link error {err}")

    def clear(self):
        """Drop a half-finished exchange left by a client that went away."""
        ms = int(self.timeout * 1000)
        self.rpc.call(DEVICE_CLEAR, struct.pack(">4I", self.link, 0, ms, ms), self.timeout)

    def write(self, cmd, timeout=None):
        t = timeout or self.timeout
        ms = int(t * 1000)
        r = self.rpc.call(DEVICE_WRITE, struct.pack(">4I", self.link, ms, ms, END_FLAG)
                          + _opaque(cmd.encode() + b"\n"), t + 1)
        err, = struct.unpack_from(">I", r)
        if err:
            raise VxiError(f"{cmd}: write error {err}")

    def _rescue(self):
        """Complete a read whose answer never came.

        DS1000Z scopes share one answer queue among all clients and never time out a read. A read
        that is given up on stays in the scope and swallows the answer to a later query. So keep
        waiting, and queue spare answers from a second link until this read gets one. Reads left
        behind by other programs are used up on the way.
        """
        helper = Instrument(self.host, self.timeout)
        try:
            for _ in range(20):
                helper.write("*IDN?")
                if select.select([self.rpc.sock], [], [], 0.4)[0]:
                    self.stalled = True
                    return
        finally:
            helper.close()
        raise TimeoutError("timed out")

    def read(self, timeout=None):
        t = timeout or self.timeout
        ms, out, self.stalled = int(t * 1000), b"", False
        while True:
            r = self.rpc.call(DEVICE_READ, struct.pack(">6I", self.link, 1 << 20, ms, ms, 0, 0), t, self._rescue)
            err, reason, n = struct.unpack_from(">3I", r)
            if err:
                raise VxiError(f"read error {err}")
            out += r[12:12 + n]
            if reason & REASON_END:
                if self.stalled:
                    raise LostReply("the answer went to another program")
                return out

    def ask(self, cmd, timeout=None):
        try:
            self.write(cmd, timeout)
            return self.read(timeout)
        except TimeoutError:
            raise TimeoutError(f"no reply to {cmd}") from None

    def close(self):
        try:
            self.rpc.call(DESTROY_LINK, struct.pack(">I", self.link), 1)
        except (OSError, struct.error):
            pass
        self.rpc.sock.close()
