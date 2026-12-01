import importlib.util
import json
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

path = Path(__file__).resolve().parents[1] / "src-tauri" / "src" / "image_docker_proxy.py"
spec = importlib.util.spec_from_file_location("image_docker_proxy", path)
proxy = importlib.util.module_from_spec(spec)
spec.loader.exec_module(proxy)
settings = {"httpProxy": "http://proxy.example:3128", "httpsProxy": "", "noProxy": "localhost"}


class DockerProxyTests(unittest.TestCase):
    def test_preserves_other_daemon_settings_and_clears_stale_proxy(self):
        value = json.loads(proxy.merge_proxy(
            b'{"debug":true,"proxies":{"https-proxy":"http://previous.example:8080"}}', settings
        ))
        self.assertTrue(value["debug"])
        self.assertEqual(value["proxies"], {
            "http-proxy": settings["httpProxy"], "no-proxy": "localhost"
        })

    def check_recovery(self, restarted, expected):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "daemon.json"
            previous = b'{"debug":false}\n'
            path.write_bytes(previous)
            original_stat = Path.stat

            def root_owned_parent(candidate, *args, **kwargs):
                actual = original_stat(candidate, *args, **kwargs)
                if candidate == path.parent:
                    return SimpleNamespace(st_uid=0, st_mode=actual.st_mode)
                return actual

            with patch.object(Path, "stat", root_owned_parent), patch.object(
                proxy, "root_command", side_effect=[True, True, restarted, True]
            ) as actions, patch.object(proxy, "proxy_is_effective", return_value=False):
                self.assertEqual(proxy.apply(path, settings), expected)
            self.assertEqual(actions.call_count, 4)
            self.assertEqual(path.read_bytes(), previous)

    def test_restores_previous_bytes_if_service_cannot_restart(self):
        self.check_recovery(False, "OPSPIER_RESTORED")

    def test_restores_previous_bytes_if_ambient_daemon_settings_override_proxy(self):
        self.check_recovery(True, "OPSPIER_INEFFECTIVE")


if __name__ == "__main__":
    unittest.main()
