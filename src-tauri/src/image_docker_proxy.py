import fcntl
import json
import os
from pathlib import Path
import stat
import subprocess
import sys
import tempfile

CONFIG = Path("/etc/docker/daemon.json")
KEYS = {
    "httpProxy": "http-proxy",
    "httpsProxy": "https-proxy",
    "noProxy": "no-proxy",
}


def merge_proxy(data, settings):
    config = json.loads(data)
    if not isinstance(config, dict) or not isinstance(config.get("proxies", {}), dict):
        raise ValueError("invalid daemon configuration")
    proxies = config.get("proxies", {})
    for name, key in KEYS.items():
        if settings[name]:
            proxies[key] = settings[name]
        else:
            proxies.pop(key, None)
    if proxies:
        config["proxies"] = proxies
    else:
        config.pop("proxies", None)
    return (json.dumps(config, indent=2) + "\n").encode()


def root_command(*args, seconds):
    try:
        return subprocess.run(
            args, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            timeout=seconds, check=False,
        ).returncode == 0
    except (OSError, subprocess.TimeoutExpired):
        return False


def proxy_is_effective(settings):
    try:
        result = subprocess.run(
            ("/usr/bin/docker", "--host", "unix:///var/run/docker.sock", "info", "--format",
             "[{{json .HTTPProxy}},{{json .HTTPSProxy}},{{json .NoProxy}}]"),
            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
            env={"PATH": "/usr/bin:/bin"}, timeout=12, check=True,
        )
        actual = json.loads(result.stdout)
        return isinstance(actual, list) and len(actual) == 3 and (
            (actual[0] or "").rstrip("/") == settings["httpProxy"].rstrip("/")
            and (actual[1] or "").rstrip("/") == settings["httpsProxy"].rstrip("/")
            and (actual[2] or "") == settings["noProxy"]
        )
    except (OSError, ValueError, TypeError, AttributeError, subprocess.SubprocessError):
        return False


def prepare(path, data, mode):
    with tempfile.NamedTemporaryFile(prefix=".opspier-docker-", dir=path.parent, delete=False) as file:
        try:
            os.fchmod(file.fileno(), mode)
            file.write(data)
            file.flush()
            os.fsync(file.fileno())
            return Path(file.name)
        except Exception:
            Path(file.name).unlink(missing_ok=True)
            raise


def apply(path, settings):
    path.parent.mkdir(mode=0o755, exist_ok=True)
    parent = path.parent.stat()
    if path.parent.is_symlink() or path.is_symlink() or parent.st_uid != 0 or parent.st_mode & 0o022:
        raise ValueError("unexpected configuration symlink")
    with os.fdopen(os.open(path.parent / ".opspier-proxy.lock",
                           os.O_WRONLY | os.O_CREAT | os.O_NOFOLLOW, 0o600), "w") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        if not root_command("/usr/bin/systemctl", "is-active", "--quiet", "docker.service", seconds=10):
            return "OPSPIER_CONFIG"
        previous = None
        mode = 0o600
        try:
            current = path.lstat()
            if not stat.S_ISREG(current.st_mode) or current.st_size > 1024 * 1024:
                return "OPSPIER_CONFIG"
            previous = path.read_bytes()
            mode = stat.S_IMODE(current.st_mode)
        except FileNotFoundError:
            pass
        updated = merge_proxy(previous if previous is not None else b"{}", settings)
        candidate = prepare(path, updated, mode)
        recovery = None
        try:
            if not root_command("/usr/bin/dockerd", "--validate", "--config-file", str(candidate), seconds=15):
                return "OPSPIER_CONFIG"
            if previous is not None:
                recovery = prepare(path, previous, mode)
            if (path.read_bytes() if path.exists() else None) != previous:
                return "OPSPIER_CONFIG"
            os.replace(candidate, path)
            restarted = root_command("/usr/bin/systemctl", "restart", "docker.service", seconds=65)
            if restarted and proxy_is_effective(settings):
                return None
            try:
                if recovery is not None:
                    os.replace(recovery, path)
                else:
                    path.unlink()
            except OSError:
                return "OPSPIER_RECOVERY"
            if not root_command("/usr/bin/systemctl", "restart", "docker.service", seconds=65):
                return "OPSPIER_RECOVERY"
            return "OPSPIER_INEFFECTIVE" if restarted else "OPSPIER_RESTORED"
        finally:
            candidate.unlink(missing_ok=True)
            if recovery:
                recovery.unlink(missing_ok=True)


def main():
    try:
        if os.geteuid() != 0:
            raise PermissionError()
        settings = json.loads(sys.stdin.buffer.read(8193))
        if set(settings) != set(KEYS) or any(
            not isinstance(value, str) or len(value) > 2048 or any(ord(c) < 32 for c in value)
            for value in settings.values()
        ):
            raise ValueError("invalid proxy settings")
        error = apply(CONFIG, settings)
    except (ValueError, OSError, TypeError, AttributeError):
        error = "OPSPIER_CONFIG"
    if error:
        sys.stderr.write(error)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
