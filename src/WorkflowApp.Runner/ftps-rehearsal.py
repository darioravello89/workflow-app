import ftplib
import hashlib
import json
import os
from pathlib import Path
import re
import ssl
import stat
import sys


HOST = "127.0.0.1"
FEATURE = "WORKFLOW-ATOMIC-NO-CLOBBER"
ABSENT = "550 WORKFLOW_ABSENT"


class Hold(Exception):
    pass


class ExtentMismatch(Exception):
    pass


class LoopbackFtps(ftplib.FTP_TLS):
    def makepasv(self):
        _, port = super().makepasv()
        if not 1024 < port <= 65535:
            raise Hold("FTPS sandbox advertised an invalid passive port.")
        return HOST, port


def validated(request):
    fields = {
        "action", "port", "caPath", "username", "password", "operationId",
        "artifactPath", "filename", "sha256", "sizeBytes",
    }
    if not isinstance(request, dict) or set(request) != fields:
        raise Hold("Invalid FTPS sandbox request.")
    if request["action"] not in ("observe", "apply") or type(request["port"]) is not int or not 1024 < request["port"] <= 65535:
        raise Hold("Invalid FTPS sandbox command.")
    for key in ("caPath", "artifactPath"):
        value = request[key]
        if not isinstance(value, str) or not Path(value).is_absolute() or re.search(r"^[\\/]{2}|[\r\n\x00]", value):
            raise Hold("FTPS sandbox requires absolute local paths.")
    for key in ("username", "password"):
        if not match(r"[\x21-\x7e]{1,128}", request[key]):
            raise Hold("Invalid FTPS sandbox credentials.")
    if not match(r"[A-Za-z0-9:._-]{1,400}", request["operationId"]):
        raise Hold("Invalid FTPS sandbox operation ID.")
    if not match(r"[A-Za-z0-9][A-Za-z0-9._-]{0,99}", request["filename"]) or request["filename"].endswith("."):
        raise Hold("Invalid FTPS sandbox filename.")
    if not match(r"[a-f0-9]{64}", request["sha256"]) or type(request["sizeBytes"]) is not int or not 0 < request["sizeBytes"] < 2**53:
        raise Hold("Invalid FTPS sandbox artifact seal.")
    return request


def match(pattern, value):
    return isinstance(value, str) and re.fullmatch(pattern, value)


class ArtifactProof:
    def __init__(self, size, sha):
        self.expected_size = size
        self.expected_sha = sha
        self.size = 0
        self.sha = hashlib.sha256()

    def update(self, chunk):
        self.size += len(chunk)
        if self.size > self.expected_size:
            raise ExtentMismatch()
        self.sha.update(chunk)

    def verified(self):
        return self.size == self.expected_size and self.sha.hexdigest() == self.expected_sha


def inspect_remote(ftp, name, size, sha):
    proof = ArtifactProof(size, sha)
    try:
        ftp.retrbinary("RETR " + name, proof.update, blocksize=65536)
    except ExtentMismatch:
        return "different"
    except ftplib.error_perm as error:
        if str(error) == ABSENT:
            return "absent"
        raise Hold("FTPS sandbox could not verify the remote file.") from None
    return "applied" if proof.verified() else "different"


def upload_staging(ftp, local, staging, size, sha):
    with open(local, "rb") as source:
        metadata = os.fstat(source.fileno())
        if not stat.S_ISREG(metadata.st_mode) or metadata.st_size != size:
            raise Hold("FTPS sandbox local artifact differs from the approved seal.")
        proof = ArtifactProof(size, sha)
        try:
            while chunk := source.read(65536):
                proof.update(chunk)
        except ExtentMismatch:
            raise Hold("FTPS sandbox local artifact differs from the approved seal.") from None
        if not proof.verified():
            raise Hold("FTPS sandbox local artifact differs from the approved seal.")
        source.seek(0)
        ftp.storbinary("STOR " + staging, source, blocksize=65536)


def use_connection(ftp, request):
    filename, size, sha = request["filename"], request["sizeBytes"], request["sha256"]
    proof = {"state": "applied", "sizeBytes": size, "sha256": sha}
    final = inspect_remote(ftp, filename, size, sha)
    if final == "applied":
        return proof
    if final == "different":
        raise Hold("FTPS final artifact has different bytes.")
    if request["action"] == "observe":
        return {"state": "absent"}
    suffix = hashlib.sha256(request["operationId"].encode("ascii")).hexdigest()[:24]
    staging = f"{filename}.workflow-{suffix}.partial"
    staged = inspect_remote(ftp, staging, size, sha)
    if staged == "absent":
        upload_staging(ftp, request["artifactPath"], staging, size, sha)
        staged = inspect_remote(ftp, staging, size, sha)
    if staged != "applied":
        raise Hold("FTPS staging bytes could not be verified against the approved seal.")
    try:
        ftp.rename(staging, filename)
    except ftplib.error_perm:
        raise Hold("FTPS final artifact conflict during no-clobber commit.") from None
    if inspect_remote(ftp, filename, size, sha) != "applied":
        raise Hold("FTPS final artifact could not be verified after commit.")
    return proof


def run(request):
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
    context.minimum_version = ssl.TLSVersion.TLSv1_2
    context.load_verify_locations(cafile=request["caPath"])
    ftp = LoopbackFtps(context=context, timeout=6)
    try:
        ftp.connect(HOST, request["port"])
        ftp.auth()
        features = ftp.sendcmd("FEAT").splitlines()
        if FEATURE not in [feature.strip() for feature in features]:
            raise Hold("FTPS sandbox server did not advertise atomic no-clobber support.")
        ftp.login(request["username"], request["password"])
        ftp.prot_p()
        return use_connection(ftp, request)
    finally:
        ftp.close()


if __name__ == "__main__":
    try:
        outcome = run(validated(json.loads(sys.stdin.buffer.read(8193))))
    except ssl.SSLCertVerificationError:
        outcome = {"state": "unknown", "reason": "FTPS TLS verification failed."}
    except Hold as error:
        outcome = {"state": "unknown", "reason": str(error)}
    except (OSError, ValueError, EOFError, ftplib.Error):
        outcome = {"state": "unknown", "reason": "FTPS sandbox transfer could not be verified."}
    print(json.dumps(outcome))
