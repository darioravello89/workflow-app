"""Minimal explicit FTPS server for the loopback rehearsal tests."""

import hmac
from io import BytesIO
import json
import os
from pathlib import Path
import re
import shutil
import socket
from socketserver import BaseRequestHandler, ThreadingTCPServer
import ssl
import sys


HOST = "127.0.0.1"


class Session(BaseRequestHandler):
    def handle(self):
        self.control = self.request
        self.stream = self.control.makefile("rb")
        self.passive = None
        self.renaming = None
        self.user = ""
        self.authenticated = False
        self.private_data = False
        self.control.settimeout(6)
        try:
            self.reply("220 Workflow FTPS fixture")
            while raw := self.stream.readline(1024):
                line = raw.decode("ascii").rstrip("\r\n")
                command, _, argument = line.partition(" ")
                if command == "QUIT":
                    self.reply("221 Goodbye")
                    break
                self.dispatch(command, argument)
        except (OSError, UnicodeError):
            pass
        finally:
            self.close_passive()
            self.stream.close()
            self.control.close()

    def reply(self, text):
        self.control.sendall((text + "\r\n").encode("ascii"))

    def dispatch(self, command, argument):
        if command == "AUTH" and argument == "TLS" and not isinstance(self.control, ssl.SSLSocket):
            self.reply("234 Proceed with TLS")
            self.stream.close()
            self.control = self.server.context.wrap_socket(self.control, server_side=True)
            self.stream = self.control.makefile("rb")
        elif not isinstance(self.control, ssl.SSLSocket):
            self.reply("534 TLS required")
        elif command == "FEAT":
            feature = " WORKFLOW-ATOMIC-NO-CLOBBER\r\n" if not self.server.mode.endswith("no-feature") else ""
            self.reply("211-Extensions\r\n" + feature + "211 End")
        elif command == "USER":
            self.user = argument
            self.reply("331 Password required")
        elif command == "PASS":
            self.authenticated = hmac.compare_digest(self.user, self.server.credentials["user"]) and hmac.compare_digest(argument, self.server.credentials["password"])
            self.reply("230 Authenticated" if self.authenticated else "530 Invalid login")
        elif not self.authenticated:
            self.reply("530 Login required")
        elif command in ("PBSZ", "TYPE"):
            self.reply("200 OK")
        elif command == "PROT" and argument == "P":
            self.private_data = True
            self.reply("200 Private data")
        elif not self.private_data:
            self.reply("534 Private data required")
        elif command == "PASV":
            self.open_passive()
        elif self.server.mode.startswith("legacy") and command == "CWD":
            self.reply("250 Directory changed" if argument == "/" else "550 Access denied")
        elif self.server.mode.startswith("legacy") and command == "MLSD":
            if self.server.mode == "legacy-denied":
                self.close_passive()
                self.reply("550 Access denied")
            else:
                rows = (f"type=file;size={path.stat().st_size}; {path.name}\r\n" for path in self.server.root.iterdir() if path.is_file())
                self.transfer(BytesIO("".join(rows).encode("ascii")), upload=False)
        elif self.server.mode.startswith("legacy") and command in ("RETR", "STOR", "SIZE", "RNFR", "RNTO", "DELE") and re.fullmatch(r"[A-Za-z0-9.][A-Za-z0-9._-]{0,159}", argument) and argument not in (".", ".."):
            self.handle_file(command, self.server.root / argument)
        elif command in ("RETR", "STOR", "RNFR", "RNTO") and re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{0,159}", argument):
            self.handle_file(command, self.server.root / argument)
        else:
            self.reply("502 Unsupported fixture command")

    def close_passive(self):
        if self.passive:
            self.passive.close()
            self.passive = None

    def open_passive(self):
        self.close_passive()
        self.passive = socket.create_server((HOST, 0))
        self.passive.settimeout(6)
        port = self.passive.getsockname()[1]
        self.reply(f"227 Entering Passive Mode (127,0,0,2,{port >> 8},{port & 255})")

    def transfer(self, file, upload):
        if not self.passive:
            self.reply("425 Start passive mode first")
            return
        self.reply("150 Opening protected binary transfer")
        raw, _ = self.passive.accept()
        self.close_passive()
        with raw:
            raw.settimeout(6)
            with self.server.context.wrap_socket(raw, server_side=True) as channel:
                with channel.makefile("rb" if upload else "wb") as stream:
                    if upload:
                        shutil.copyfileobj(stream, file)
                    else:
                        shutil.copyfileobj(file, stream)
                channel.unwrap().close()
        self.reply("226 Transfer complete")

    def handle_file(self, command, path):
        temporary = path.name.endswith(".partial") or (self.server.mode.startswith("legacy") and path.name.endswith(".upload"))
        if command == "RETR":
            try:
                with path.open("rb") as file:
                    self.transfer(file, upload=False)
            except FileNotFoundError:
                self.close_passive()
                self.reply("550 WORKFLOW_ABSENT")
        elif command == "SIZE" and path.is_file():
            self.reply(f"213 {path.stat().st_size}")
        elif command == "DELE" and temporary and path.is_file():
            path.unlink()
            self.reply("250 Temporary removed")
        elif command == "STOR" and temporary:
            try:
                with path.open("xb") as file:
                    self.transfer(file, upload=True)
            except FileExistsError:
                self.close_passive()
                self.reply("550 WORKFLOW_CONFLICT")
        elif command == "RNFR" and temporary and path.is_file():
            self.renaming = path
            self.reply("350 Rename target required")
        elif command == "RNTO" and self.renaming and not temporary:
            try:
                if self.server.mode == "racing":
                    with path.open("xb") as file:
                        file.write(b"competing fixture bytes")
                if self.server.mode.startswith("legacy-replace"):
                    os.replace(self.renaming, path)
                else:
                    os.link(self.renaming, path)
                    self.renaming.unlink()
                if self.server.mode.endswith("lost-rnto"):
                    self.control.shutdown(socket.SHUT_RDWR)
                    raise ConnectionAbortedError()
                self.reply("250 Committed without replacing the destination")
            except FileExistsError:
                self.reply("550 WORKFLOW_CONFLICT")
            finally:
                self.renaming = None
        else:
            self.reply("550 Invalid fixture path or mode")


if __name__ == "__main__":
    cert, key, root, mode = sys.argv[1:]
    credentials = json.load(sys.stdin)
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    context.minimum_version = ssl.TLSVersion.TLSv1_2
    context.load_cert_chain(cert, key)
    with ThreadingTCPServer((HOST, 0), Session) as server:
        server.context = context
        server.credentials = credentials
        server.root = Path(root)
        server.mode = mode
        print(server.server_address[1], flush=True)
        server.serve_forever()
