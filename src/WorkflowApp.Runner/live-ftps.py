"""Invoke the installed XSoft FTPS publisher and verify the exact effect separately."""

import ftplib
import hashlib
import json
import runpy
import ssl
import sys
from contextlib import contextmanager


class Unverified(Exception):
    pass


class LargerArtifact(Exception):
    pass


def rejected_code(error):
    reply = str(error)
    if reply.startswith(("530 ", "532 ")) or (
        reply.startswith("550 ") and ("permission denied" in reply.lower() or "access denied" in reply.lower())
    ):
        return "access-denied"
    return "remote-rejected"


def inspect(ftp, artifact, absent_reply):
    name = artifact["fileName"]
    found = [facts for candidate, facts in ftp.mlsd() if candidate == name]
    if len(found) > 1 or (found and found[0].get("type") != "file"):
        raise Unverified("remote-different")

    digest = hashlib.sha256()
    count = 0

    def consume(data):
        nonlocal count
        count += len(data)
        if count > artifact["sizeBytes"]:
            raise LargerArtifact()
        digest.update(data)

    try:
        ftp.retrbinary("RETR " + name, consume, blocksize=1024 * 1024)
    except LargerArtifact:
        raise Unverified("remote-different") from None
    except ftplib.error_perm as error:
        if not found and str(error).startswith("550 "):
            if rejected_code(error) == "access-denied":
                raise Unverified("access-denied") from None
            if absent_reply is not None and str(error) == absent_reply:
                return {"state": "absent"}
            raise Unverified("absence-unverified") from None
        raise

    if count != artifact["sizeBytes"] or digest.hexdigest() != artifact["sha256"]:
        raise Unverified("remote-different")
    return {"state": "applied", "sizeBytes": count, "sha256": digest.hexdigest()}


def run(request):
    installed = runpy.run_path(request["publisherPath"])
    mode = request["action"]
    if mode == "profile":
        profile = installed["load_config"](request["envPath"], request["kind"] == "installer-ftps")
        return {"state": "profile", "target": {"host": profile["host"], "port": profile["port"],
                "tlsServerName": profile["server_name"], "directory": profile["directory"]}}
    publisher = installed["Publisher"]
    requested = request["profile"]
    baseline = request["baseline"]

    class PinnedPublisher(publisher):
        def plan(self, ftp):
            result = super().plan(ftp)
            if mode == "replace-existing" and result["operation"] != "update":
                raise Unverified("baseline-absent")
            return result

        @contextmanager
        def connection(self, create=False):
            # Directories for enabled profiles are provisioned by the operator.
            # The publisher must never create or change a remote directory.
            with super().connection(create=False) as ftp:
                if create:
                    if mode == "replace-existing":
                        try:
                            inspect(ftp, {**artifact, **baseline}, None)
                        except Unverified as error:
                            if str(error) == "remote-different":
                                raise Unverified("baseline-different") from None
                            raise
                    elif request["noClobberFeature"] not in map(str.strip, ftp.sendcmd("FEAT").splitlines()):
                        raise Unverified("no-clobber-unverified")
                yield ftp

    artifact = request["artifact"]
    # Installer public-download checks belong to the separate HTTPS adapter.
    worker = PinnedPublisher(request["envPath"], artifact, public_check=lambda size: None)
    profile = worker.config
    if (profile["host"], profile["port"], profile["server_name"], profile["directory"], worker.subdirectory) != (
        requested["host"], requested["port"], requested["tlsServerName"], requested["directory"], requested["relativeDirectory"],
    ):
        raise Unverified("profile-mismatch")

    if mode != "replace-existing" or baseline == {key: artifact[key] for key in ("sha256", "sizeBytes")}:
        with worker.connection() as ftp:
            result = inspect(ftp, artifact, request["absentReply"])
        if mode != "apply" or result["state"] == "applied":
            if mode == "replace-existing" and result["state"] != "applied":
                raise Unverified("baseline-absent")
            return result

    worker.prepare()
    worker.publish()
    # The installed publisher verifies the temporary SHA and final SIZE.
    # An independent new connection proves the named final object by RETR.
    with worker.connection() as ftp:
        result = inspect(ftp, artifact, request["absentReply"])
    if result["state"] != "applied":
        raise Unverified("transfer-unverified")
    return result


if __name__ == "__main__":
    try:
        output = run(json.loads(sys.stdin.buffer.read(16_385)))
    except Unverified as error:
        output = {"state": "unknown", "reason": str(error)}
    except ssl.SSLError:
        output = {"state": "unknown", "reason": "tls-unverified"}
    except ftplib.Error as error:
        output = {"state": "unknown", "reason": rejected_code(error)}
    except Exception:
        output = {"state": "unknown", "reason": "transfer-unverified"}
    print(json.dumps(output))
