"""Local broadcast discovery when a client receives no working gateway."""
from ipaddress import IPv4Address
import socket
from threading import Event, Thread

PORT = 8788
REQUEST = b"otaq-hesab:find:1"
REPLY = b"otaq-hesab:room:1"


class Discovery:
    def __init__(self, server):
        self.server = server
        self.finished = Event()
        self.socket = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        try:
            self.socket.bind(("", PORT))
            self.socket.settimeout(0.3)
        except OSError:
            self.socket.close()
            raise
        self.thread = Thread(target=self.listen, name="otaq-discovery", daemon=True)
        self.thread.start()

    def listen(self):
        while not self.finished.is_set():
            try:
                query, peer = self.socket.recvfrom(len(REQUEST) + 1)
                if query != REQUEST:
                    continue
                address = IPv4Address(peer[0])
                if any(peer[0] != ip and address in network
                       for ip, network in self.server.hotspot_routes.items()):
                    self.socket.sendto(REPLY, peer)
            except TimeoutError:
                continue
            except OSError:
                return

    def close(self):
        self.finished.set()
        self.socket.close()
        self.thread.join(timeout=1)
