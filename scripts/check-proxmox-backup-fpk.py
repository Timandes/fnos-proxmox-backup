#!/usr/bin/env python3
"""Read back the actual archive; never extract or execute its files."""
import argparse
import io
import json
import tarfile
from pathlib import PurePosixPath

parser = argparse.ArgumentParser()
parser.add_argument("package")
parser.add_argument("--signed", action="store_true")
args = parser.parse_args()

def read(archive, name):
    matches = [m for m in archive.getmembers() if m.name.removeprefix("./") == name]
    assert len(matches) == 1 and matches[0].isreg(), name
    return archive.extractfile(matches[0]).read()

with tarfile.open(args.package, "r:*") as package:
    manifest = dict(tuple(part.strip() for part in line.split("=", 1)) for line in read(package, "manifest").decode().splitlines() if "=" in line)
    assert manifest["appname"] == "proxmox-backup"
    assert manifest["display_name"] == "Proxmox Backup"
    assert manifest["platform"] == "x86"
    assert manifest["install_dep_apps"] == "nodejs_v22:cn.timandes.fnos.pbs-cli"
    assert "service_port" not in manifest
    assert json.loads(read(package, "config/privilege"))["defaults"]["run-as"] == "package"
    assert json.loads(read(package, "config/resource")) == {
        "data-share": {"shares": [{"name": "proxmox-backup/test-data"}]},
        "api-scope": ["trim.file.sharedAccess", "trim.file.userAcl"],
    }
    assert manifest["os_min_version"] == "1.2.0401"
    assert any(m.isfile() and m.mode & 0o100 and m.name.removeprefix("./") == "cmd/main" for m in package)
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
        ui = json.loads(read(app, "ui/config"))[".url"][manifest["desktop_applaunchname"]]
        assert ui["gatewayPrefix"] == ui["url"] == "/app/proxmox-backup"
        assert ui["gatewaySocket"] == "proxmox-backup.sock"
        assert ui["allUsers"] is False
        for size in (64, 256):
            assert read(app, f"ui/images/icon_{size}.png").startswith(b"\x89PNG\r\n\x1a\n")
        assert b"Apache License" in read(app, "server/licenses/Apache-2.0.txt")
        read(app, "server/proxmox-backup-gateway.mjs")
        read(app, "server/proxmox-backup-connection.mjs")
        for module in ("workflow", "files", "shares", "process"):
            read(app, f"server/proxmox-backup-{module}.mjs")
        helper = read(app, "server/bin/pb-publish")
        assert helper[:4] == b"\x7fELF" and helper[18:20] == b"\x3e\x00", "publish helper must be Linux x86-64"
        assert next(m for m in app if m.name.removeprefix('./') == 'server/bin/pb-publish').mode & 0o777 == 0o700
        launcher = read(app, 'server/bin/pb-cli')
        assert launcher[:4] == b'\x7fELF' and launcher[18:20] == b'\x3e\x00'
        assert next(m for m in app if m.name.removeprefix('./') == 'server/bin/pb-cli').mode & 0o777 == 0o700
        read(app, "server/dist-fnos/index.html")
        assert any("测试连接".encode() in read(app, n) for n in (m.name.removeprefix("./") for m in app) if n.startswith("server/dist-fnos/assets/") and n.endswith(".js"))
        assert json.loads(read(app, "server/node_modules/express/package.json"))["name"] == "express"
        names = {m.name.removeprefix("./") for m in app}
        assert not any(PurePosixPath(n).name in {"proxmox-backup-client", "proxmox-backup-server.mjs", "vite", ".DS_Store", "developer.key"} for n in names)
        assert any(b"CLI \xe7\x89\x88\xe6\x9c\xac\xe6\x8e\xa2\xe6\xb5\x8b" in read(app, n) for n in names if n.startswith("server/dist-fnos/assets/") and n.endswith(".js"))
print("FPK readback OK")
