#!/usr/bin/env python3
"""Read back an FPK and optionally extract its validated app to a new directory."""
import argparse
import io
import json
import os
import re
import shutil
import tarfile
from pathlib import Path, PurePosixPath

if not __debug__:
    raise SystemExit("FPK checks require Python assertions; disable Python optimization.")

parser = argparse.ArgumentParser()
parser.add_argument("package")
parser.add_argument("--signed", action="store_true")
parser.add_argument("--extract-app", metavar="NEW_DIRECTORY")
parser.add_argument("--extract-package", metavar="NEW_DIRECTORY")
args = parser.parse_args()
source_version = json.loads((Path(__file__).resolve().parent.parent / "package.json").read_text())["version"]
assert re.fullmatch(r"(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)", source_version), "invalid source version"

def normalized(name):
    assert isinstance(name, str) and name and "\\" not in name
    assert not any(ord(c) < 32 or ord(c) == 127 for c in name), "control character in archive path"
    path = PurePosixPath(name)
    assert not path.is_absolute() and ".." not in path.parts, "unsafe archive path"
    return str(path)

def validate(archive):
    names = set()
    size = 0
    for count, member in enumerate(archive, start=1):
        assert count <= 25000, "too many archive members"
        name = normalized(member.name)
        assert name not in names, "duplicate archive member"
        assert member.isdir() or member.isreg(), "archive links and special files are forbidden"
        assert member.size >= 0 and member.size <= 64 * 1024 * 1024, "oversized archive member"
        size += member.size
        assert size <= 256 * 1024 * 1024, "oversized archive"
        assert member.mode & 0o7000 == 0, "special permission bits are forbidden"
        assert name != "." or member.isdir(), "archive root must be a directory"
        names.add(name)
    files = {normalized(m.name) for m in archive.getmembers() if m.isreg()}
    for name in names:
        assert not any(str(parent) in files for parent in PurePosixPath(name).parents), "file used as parent"

def extract_app(archive, directory):
    destination = Path(directory)
    destination.mkdir(mode=0o700)
    try:
        for member in archive.getmembers():
            name = normalized(member.name)
            if name == ".":
                continue
            target = destination / name
            target.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
            if member.isdir():
                target.mkdir(mode=0o700, exist_ok=True)
            else:
                descriptor = os.open(target, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
                with os.fdopen(descriptor, "wb") as output, archive.extractfile(member) as source:
                    shutil.copyfileobj(source, output)
                target.chmod(0o700 if member.mode & 0o111 else 0o600)
    except BaseException:
        shutil.rmtree(destination)
        raise

def read(archive, name):
    matches = [m for m in archive.getmembers() if m.name.removeprefix("./") == name]
    assert len(matches) == 1 and matches[0].isreg(), name
    return archive.extractfile(matches[0]).read()

with tarfile.open(args.package, "r:*") as package:
    validate(package)
    manifest = dict(tuple(part.strip() for part in line.split("=", 1)) for line in read(package, "manifest").decode().splitlines() if "=" in line)
    assert manifest["version"] == source_version, "FPK and source versions must match"
    assert manifest["appname"] == "proxmox-backup"
    assert manifest["display_name"] == "Proxmox Backup"
    assert manifest["platform"] == "x86"
    assert manifest["install_dep_apps"] == "nodejs_v22:cn.timandes.fnos.pbs-cli"
    assert "service_port" not in manifest
    assert json.loads(read(package, "config/privilege"))["defaults"]["run-as"] == "package"
    assert json.loads(read(package, "config/resource")) == {
        "api-scope": ["trim.file.sharedAccess", "trim.file.userAcl"],
    }
    assert manifest["os_min_version"] == "1.2.0401"
    assert any(m.isfile() and m.mode & 0o100 and m.name.removeprefix("./") == "cmd/main" for m in package)
    for script in ("uninstall_init", "uninstall_callback"):
        assert read(package, "cmd/"+script).startswith(b"#!/")
        assert next(m for m in package if m.name.removeprefix('./') == "cmd/"+script).mode & 0o100
    wizard=json.loads(read(package,"wizard/uninstall"))
    item=next(i for step in wizard for i in step["items"] if i.get("field")=="PB_UNINSTALL_CONFIRM")
    assert item["type"]=="radio" and "initValue" not in item
    assert [o["value"] for o in item["options"]]==["delete"] and any(r.get("required") is True for r in item["rules"])
    for icon in ("ICON.PNG", "ICON_256.PNG"):
        assert read(package, icon).startswith(b"\x89PNG\r\n\x1a\n")
    member_names = {m.name.removeprefix("./") for m in package}
    assert "LICENSE" not in member_names, "FPK root LICENSE must not trigger installer prompt"
    if args.signed:
        for name in ("signature.json", "checksums.json", "developer.crt"):
            assert read(package, "META-INF/" + name), name
    else:
        assert not any(name.startswith("META-INF/") for name in member_names)
    with tarfile.open(fileobj=io.BytesIO(read(package, "app.tgz")), mode="r:*") as app:
        validate(app)
        ui = json.loads(read(app, "ui/config"))[".url"][manifest["desktop_applaunchname"]]
        assert ui["gatewayPrefix"] == ui["url"] == "/app/proxmox-backup"
        assert ui["gatewaySocket"] == "proxmox-backup.sock"
        assert ui["allUsers"] is False
        for size in (64, 256):
            assert read(app, f"ui/images/icon_{size}.png").startswith(b"\x89PNG\r\n\x1a\n")
        assert b"Apache License" in read(app, "server/licenses/Apache-2.0.txt")
        read(app, "server/proxmox-backup-gateway.mjs")
        read(app, "server/proxmox-backup-connection.mjs")
        for module in ("workflow", "files", "space", "shares", "process", "history", "errors", "schedule", "task-revision", "model", "store", "migration", "lifecycle", "service", "cron-adapter", "schema", "store-upgrade", "run-store", "run-process", "run-worker", "operations", "cli", "executor", "scheduler", "scheduler-process", "query", "query-worker"):
            read(app, f"server/proxmox-backup-{module}.mjs")
        helper = read(app, "server/bin/pb-publish")
        assert helper[:4] == b"\x7fELF" and helper[18:20] == b"\x3e\x00", "publish helper must be Linux x86-64"
        assert next(m for m in app if m.name.removeprefix('./') == 'server/bin/pb-publish').mode & 0o777 == 0o700
        launcher = read(app, 'server/bin/pb-cli')
        assert launcher[:4] == b'\x7fELF' and launcher[18:20] == b'\x3e\x00'
        assert next(m for m in app if m.name.removeprefix('./') == 'server/bin/pb-cli').mode & 0o777 == 0o700
        cleanup=read(app,"server/bin/pb-cleanup")
        assert cleanup[:4]==b'\x7fELF' and cleanup[18:20]==b'\x3e\x00'
        assert next(m for m in app if m.name.removeprefix('./')=='server/bin/pb-cleanup').mode & 0o777 == 0o700
        supervisor = read(app, "server/bin/pb-run")
        assert supervisor[:5] == b'\x7fELF\x02' and supervisor[5:6] == b'\x01' and supervisor[18:20] == b'\x3e\x00', "run supervisor must be Linux x86-64 ELF64 little-endian"
        assert next(m for m in app if m.name.removeprefix('./') == 'server/bin/pb-run').mode & 0o777 == 0o700
        cron = json.loads(read(app, "server/node_modules/node-cron/package.json"))
        assert cron["name"] == "node-cron" and cron["version"] == "4.6.0" and cron["license"] == "ISC"
        license_text = read(app, "server/licenses/node-cron-ISC.txt")
        assert b"ISC License" in license_text and b"Permission to use, copy, modify" in license_text and b"THE SOFTWARE IS PROVIDED" in license_text
        abi=lambda data:max((tuple(map(int,m)) for m in re.findall(rb'GLIBC_(\d+)\.(\d+)',data)),default=(0,0))
        assert abi(supervisor)<=max(abi(helper),abi(launcher)), 'run supervisor raises the native runtime ABI requirement'
        assert abi(cleanup)<=max(abi(helper),abi(launcher)), 'cleanup helper raises the native runtime ABI requirement'
        read(app, "server/dist-fnos/index.html")
        assert any("测试连接".encode() in read(app, n) for n in (m.name.removeprefix("./") for m in app) if n.startswith("server/dist-fnos/assets/") and n.endswith(".js"))
        assert json.loads(read(app, "server/node_modules/express/package.json"))["name"] == "express"
        names = {m.name.removeprefix("./") for m in app}
        assert not any(n.startswith("server/node_modules/happy-dom/") or n.startswith("server/node_modules/vite/") for n in names), "development dependency in production package"
        assert "server/package.json" not in names and "server/package-lock.json" not in names
        assert not any(PurePosixPath(n).name in {"proxmox-backup-client", "proxmox-backup-server.mjs", "vite", ".DS_Store", "developer.key"} for n in names)
        assert any(b"CLI \xe7\x89\x88\xe6\x9c\xac\xe6\x8e\xa2\xe6\xb5\x8b" in read(app, n) for n in names if n.startswith("server/dist-fnos/assets/") and n.endswith(".js"))
        for n in names:
            filename=PurePosixPath(n).name
            assert not any(v in filename for v in (".sqlite", ".db-journal")) and not filename.endswith((".db", ".key", ".pem", ".migrated")) and filename not in {"tasks.json","runs.json","credentials.json"}, "runtime secret/state artifact"
        if args.extract_app:
            extract_app(app, args.extract_app)
    if args.extract_package:
        extract_app(package,args.extract_package)
print("FPK readback OK")
