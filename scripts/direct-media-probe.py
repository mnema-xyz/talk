#!/usr/bin/env python3
"""Checks that a member's media packets reach the voice engine directly.

It opens a connection test (POST /api/webrtc/probe) as a signed-in member and
sends the STUN check a browser would send first to the voice port. Only the
socket that knows this very connection answers it, so a success proves the way
from the published port to the member; the address in the server's answer is
ignored, because the caller says where the port is published.

Usage: direct-media-probe.py <base URL> <curl cookie file> <host> <UDP port>
Standard library only.
"""
import base64
import hashlib
import hmac
import json
import os
import re
import socket
import struct
import sys
import urllib.request
import zlib

MAGIC = 0x2112A442
BINDING_REQUEST, BINDING_SUCCESS = 0x0001, 0x0101
USERNAME, INTEGRITY, PRIORITY, CONTROLLING, FINGERPRINT = 0x0006, 0x0008, 0x0024, 0x802A, 0x8028
ATTEMPTS, WAIT_SECONDS = 10, 0.5


def offer(ufrag, pwd):
    digest = ":".join(f"{b:02X}" for b in os.urandom(32))
    return "\r\n".join([
        "v=0", "o=- 1 1 IN IP4 0.0.0.0", "s=-", "t=0 0", "a=group:BUNDLE 0",
        "m=application 9 UDP/DTLS/SCTP webrtc-datachannel", "c=IN IP4 0.0.0.0",
        "a=setup:actpass", "a=mid:0", "a=sctp-port:5000",
        f"a=ice-ufrag:{ufrag}", f"a=ice-pwd:{pwd}", f"a=fingerprint:sha-256 {digest}", ""])


def attribute(kind, value):
    return struct.pack(">HH", kind, len(value)) + value + b"\0" * (-len(value) % 4)


def message(body, length, transaction):
    return struct.pack(">HHI", BINDING_REQUEST, length, MAGIC) + transaction + body


def binding_request(username, password, transaction):
    """A Binding request with the short-term credential of RFC 8445, section 7.2.2."""
    body = attribute(USERNAME, username.encode()) + attribute(PRIORITY, struct.pack(">I", 1 << 24))
    body += attribute(CONTROLLING, os.urandom(8))
    signed = message(body, len(body) + 24, transaction)
    body += attribute(INTEGRITY, hmac.new(password.encode(), signed, hashlib.sha1).digest())
    whole = message(body, len(body) + 8, transaction)
    return whole + attribute(FINGERPRINT, struct.pack(">I", zlib.crc32(whole) ^ 0x5354554E))


def open_connection_test(base, cookie_file):
    # curl writes HttpOnly cookies behind a comment mark.
    with open(cookie_file) as f:
        lines = f.read().replace("#HttpOnly_", "")
    cookies = [line.split("\t") for line in lines.splitlines() if line.count("\t") == 6]
    ufrag, pwd = (base64.b64encode(os.urandom(n)).decode().replace("=", "") for n in (6, 24))
    request = urllib.request.Request(
        base + "/api/webrtc/probe", json.dumps({"sdp": offer(ufrag, pwd)}).encode(),
        {"Content-Type": "application/json", "Origin": base, "Cookie": "; ".join(f"{c[5]}={c[6]}" for c in cookies)})
    with urllib.request.urlopen(request, timeout=10) as response:
        answer = json.load(response)["sdp"]
    found = [re.search(rf"^a=ice-{name}:(\S+)", answer, re.M) for name in ("ufrag", "pwd")]
    if not all(found):
        sys.exit("the server's answer has no ICE credentials")
    return f"{found[0][1]}:{ufrag}", found[1][1]


def answered(host, port, username, password):
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
        sock.settimeout(WAIT_SECONDS)
        for _ in range(ATTEMPTS):
            transaction = os.urandom(12)
            sock.sendto(binding_request(username, password, transaction), (host, port))
            try:
                while True:
                    data = sock.recv(2048)
                    if data[8:20] == transaction and data[:2] == struct.pack(">H", BINDING_SUCCESS):
                        return True
            except OSError:  # nothing within the wait, or the port is closed
                continue
    return False


def main():
    if len(sys.argv) != 5:
        sys.exit(__doc__)
    base, cookie_file, host, port = sys.argv[1:]
    username, password = open_connection_test(base, cookie_file)
    if not answered(host, int(port), username, password):
        sys.exit("no answer: media packets that arrive on the voice port do not reach the member")
    print("media packets reach the member directly")


if __name__ == "__main__":
    main()
