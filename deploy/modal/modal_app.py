"""Turnup live Testnet backend on Modal.

Deploys the Turnup server against a real 5-node fnn v0.10.1 cluster on CKB
Testnet, with the SQLite database and the fnn node state persisted on a Modal
Volume.

Deploy (from the repository root):
    modal secret create turnup-testnet-secrets \
        TURNUP_CKB_PRIVATE_KEY=... TURNUP_ADMIN_TOKEN=...
    modal deploy deploy/modal/modal_app.py
"""

from __future__ import annotations

import os
import shutil
import sqlite3
import subprocess
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path

import modal

APP_NAME = "turnup-live"
NODE_VERSION = "24.13.0"
PNPM_VERSION = "12.29.0"
SECRET_NAME = "turnup-testnet-secrets"
VOLUME_NAME = "turnup-testnet-state"

_HERE = Path(__file__).resolve()
REPO_ROOT = _HERE.parents[2] if len(_HERE.parents) > 2 else Path("/app/turnup")
REMOTE_REPO = "/app/turnup"
VOLUME_MOUNT = "/vol"
LOCAL_STATE_DIR = "/tmp/turnup-data"
LOCAL_FNN_DIR = f"{LOCAL_STATE_DIR}/fnn"
REMOTE_FNN_BIN = f"{REMOTE_REPO}/fnn-bin/fnn"
REMOTE_FIBER_CONFIG = f"{REMOTE_REPO}/nodes.testnet.json"
SERVER_PORT = 3001
DB_NAME = "turnup-live.db"
SYNC_INTERVAL_SECONDS = 45
HEALTH_WAIT_SECONDS = 30

app = modal.App(APP_NAME)
volume = modal.Volume.from_name(VOLUME_NAME, create_if_missing=True)

image = (
    modal.Image.debian_slim(python_version="3.11")
    .apt_install("bash", "ca-certificates", "curl", "procps", "tar", "xz-utils")
    .run_commands(
        # Official Node 24 Linux x64 build, unpacked over /usr/local so that
        # node, npm, npx and corepack land on PATH without extra symlinks.
        f"curl -fsSL https://nodejs.org/dist/v{NODE_VERSION}/node-v{NODE_VERSION}-linux-x64.tar.xz -o /tmp/node.tar.xz",
        "tar -xJf /tmp/node.tar.xz -C /usr/local --strip-components=1 "
        "--exclude=CHANGELOG.md --exclude=LICENSE --exclude=README.md",
        "rm -f /tmp/node.tar.xz",
        "node -v",
        "corepack enable",
        f"corepack install --global pnpm@{PNPM_VERSION}",
        "pnpm -v",
    )
    .add_local_dir(
        str(REPO_ROOT),
        REMOTE_REPO,
        copy=True,
        ignore=[
            ".git",
            ".git/**",
            "node_modules",
            "**/node_modules",
            "data",
            "data/**",
            "fnn-bin",
            "fnn-bin/**",
            "design-refs",
            "design-refs/**",
            "mockups",
            "mockups/**",
            "mockups-v2",
            "mockups-v2/**",
            "docs",
            "docs/**",
            "nodes.*.json",
            "*.db",
            "*.db-*",
            "*.log",
            "packages/ckb/contracts/turnup-registry/target",
            "packages/ckb/contracts/turnup-registry/target/**",
        ],
    )
    .run_commands(
        f"bash {REMOTE_REPO}/packages/fiber/scripts/install-fnn.sh",
        f"cd {REMOTE_REPO} && pnpm install --frozen-lockfile && pnpm build",
    )
)

_start_lock = threading.Lock()
_started = False


def _clean_stale_runtime_files(root: Path) -> None:
    """Remove pid files and RocksDB LOCK files left behind by a previous run."""
    if not root.exists():
        return
    for path in root.rglob("*"):
        try:
            if not path.is_file():
                continue
            if path.suffix == ".pid" or path.name == "LOCK":
                path.unlink()
        except OSError as exc:
            print(f"[turnup] could not remove stale {path}: {exc}", flush=True)


def _prepare_local_state() -> None:
    """Materialise volume state under /tmp because RocksDB mmap dislikes FUSE."""
    local_root = Path(LOCAL_STATE_DIR)
    local_root.mkdir(parents=True, exist_ok=True)
    Path(LOCAL_FNN_DIR).mkdir(parents=True, exist_ok=True)

    remote_fnn = Path(VOLUME_MOUNT) / "fnn"
    if remote_fnn.exists():
        shutil.copytree(remote_fnn, LOCAL_FNN_DIR, dirs_exist_ok=True)
        print(f"[turnup] copied fnn state from {remote_fnn}", flush=True)
    else:
        print(f"[turnup] no persisted fnn state at {remote_fnn}", flush=True)

    _clean_stale_runtime_files(Path(LOCAL_FNN_DIR))

    remote_db = Path(VOLUME_MOUNT) / DB_NAME
    local_db = local_root / DB_NAME
    if remote_db.exists():
        for suffix in ("", "-wal", "-shm"):
            source = remote_db.with_name(remote_db.name + suffix)
            if source.exists():
                shutil.copyfile(source, local_db.with_name(local_db.name + suffix))
        print(f"[turnup] copied database from {remote_db}", flush=True)

    remote_config = Path(VOLUME_MOUNT) / "nodes.testnet.json"
    if remote_config.exists():
        shutil.copyfile(remote_config, REMOTE_FIBER_CONFIG)
        print(f"[turnup] restored fiber config from {remote_config}", flush=True)


def _cluster_env() -> dict[str, str]:
    env = dict(os.environ)
    env.update(
        {
            "TURNUP_FNN_DATA_DIR": LOCAL_FNN_DIR,
            "FNN_BIN": REMOTE_FNN_BIN,
            "TURNUP_AUTO_ACCEPT_CKB": "500",
            "TURNUP_CHANNEL_CKB": "500",
            "TURNUP_FNN_CONFIG": REMOTE_FIBER_CONFIG,
            "PATH": f"{os.environ.get('PATH', '')}:/usr/local/bin",
        }
    )
    return env


def _run_step(label: str, command: list[str], timeout: int) -> bool:
    print(f"[turnup] {label}: {' '.join(command)}", flush=True)
    try:
        result = subprocess.run(
            command,
            cwd=REMOTE_REPO,
            env=_cluster_env(),
            timeout=timeout,
            check=False,
        )
    except subprocess.TimeoutExpired:
        print(f"[turnup] {label} timed out after {timeout}s", flush=True)
        return False
    except OSError as exc:
        print(f"[turnup] {label} failed to start: {exc}", flush=True)
        return False
    if result.returncode != 0:
        print(f"[turnup] {label} exited with code {result.returncode}", flush=True)
        return False
    print(f"[turnup] {label} finished", flush=True)
    return True


def _start_cluster() -> bool:
    started = _run_step(
        "cluster start",
        ["bash", f"{REMOTE_REPO}/packages/fiber/scripts/cluster.sh", "start"],
        timeout=600,
    )
    if not started:
        return False
    return _run_step(
        "setup channels",
        ["node", f"{REMOTE_REPO}/packages/fiber/scripts/setup-channels.mjs"],
        timeout=1800,
    )


def _sync_database_once(src: Path, dst: Path) -> None:
    if not src.exists():
        return
    tmp = dst.with_name(dst.name + ".tmp")
    tmp.unlink(missing_ok=True)

    source = sqlite3.connect(f"file:{src}?mode=ro", uri=True, timeout=15)
    target = sqlite3.connect(str(tmp), timeout=15)
    try:
        source.backup(target)
        target.commit()
    finally:
        target.close()
        source.close()

    try:
        os.replace(tmp, dst)
    except OSError:
        shutil.copyfile(tmp, dst)
        tmp.unlink(missing_ok=True)

    # The backup already contains any WAL content, so stale sidecars from an
    # older volume snapshot must not be replayed against the new main file.
    for suffix in ("-wal", "-shm"):
        stale = dst.with_name(dst.name + suffix)
        if stale.exists():
            stale.unlink()

    volume.commit()


def _sync_database_forever(stop_event: threading.Event) -> None:
    src = Path(LOCAL_STATE_DIR) / DB_NAME
    dst = Path(VOLUME_MOUNT) / DB_NAME
    while not stop_event.is_set():
        try:
            _sync_database_once(src, dst)
        except Exception as exc:  # never let the sync thread kill the server
            print(f"[turnup] database sync failed: {exc}", flush=True)
        stop_event.wait(SYNC_INTERVAL_SECONDS)


def _wait_for_health(timeout_seconds: float) -> bool:
    deadline = time.time() + timeout_seconds
    url = f"http://127.0.0.1:{SERVER_PORT}/api/health"
    while time.time() < deadline:
        try:
            with urllib.request.urlopen(url, timeout=2) as response:
                if response.status == 200:
                    return True
        except (urllib.error.URLError, OSError, ValueError):
            pass
        time.sleep(0.5)
    return False


def _start_server() -> subprocess.Popen[str]:
    server_env = dict(os.environ)
    server_env.update(
        {
            "PORT": str(SERVER_PORT),
            "HOST": "0.0.0.0",
            "TURNUP_DB_PATH": f"{LOCAL_STATE_DIR}/{DB_NAME}",
            "TURNUP_FIBER_CONFIG": REMOTE_FIBER_CONFIG,
            "TURNUP_CKB_MODE": "testnet",
            "TURNUP_CKB_CONFIRM_IMMEDIATELY": "0",
            "TURNUP_DEMO_MODE": "1",
            "TURNUP_PUBLIC_SANDBOX": "1",
            "TURNUP_PUBLIC_ORIGIN": os.environ.get(
                "TURNUP_PUBLIC_ORIGIN", "https://getturnup.onrender.com"
            ),
        }
    )
    process = subprocess.Popen(
        ["node", f"{REMOTE_REPO}/packages/server/dist/src/main.js"],
        cwd=REMOTE_REPO,
        env=server_env,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        bufsize=1,
    )

    def _pump() -> None:
        assert process.stdout is not None
        for line in process.stdout:
            print(f"[server] {line.rstrip()}", flush=True)

    threading.Thread(target=_pump, name="server-log", daemon=True).start()
    return process


@app.function(
    image=image,
    volumes={VOLUME_MOUNT: volume},
    secrets=[modal.Secret.from_name(SECRET_NAME)],
    cpu=2.0,
    memory=2048,
    min_containers=1,
    max_containers=1,
    scaledown_window=300,
)
@modal.concurrent(max_inputs=100)
@modal.web_server(SERVER_PORT, startup_timeout=180)
def web() -> None:
    """Boot the fnn cluster and the Turnup server, then return.

    Modal polls port 3001 after this function returns, so it must not block.
    Raise startup_timeout above if the first cold start has to open fresh
    on-chain channels.
    """
    global _started
    with _start_lock:
        if _started:
            print("[turnup] web() already booted in this container", flush=True)
            return

        _prepare_local_state()

        cluster_ready = _start_cluster()
        if cluster_ready:
            generated = Path(REMOTE_FIBER_CONFIG)
            if generated.exists():
                shutil.copyfile(generated, Path(VOLUME_MOUNT) / "nodes.testnet.json")
                try:
                    volume.commit()
                except Exception as exc:
                    print(f"[turnup] volume commit failed: {exc}", flush=True)
        elif not Path(REMOTE_FIBER_CONFIG).exists():
            raise RuntimeError(
                "fnn cluster did not start and no fiber config is available; "
                "check the cluster and setup-channels logs above"
            )

        stop_event = threading.Event()
        threading.Thread(
            target=_sync_database_forever,
            args=(stop_event,),
            name="db-sync",
            daemon=True,
        ).start()

        _start_server()

        if _wait_for_health(HEALTH_WAIT_SECONDS):
            print(f"[turnup] server healthy on port {SERVER_PORT}", flush=True)
        else:
            print(
                f"[turnup] server not healthy after {HEALTH_WAIT_SECONDS}s, "
                "leaving it to Modal readiness polling",
                flush=True,
            )

        _started = True
