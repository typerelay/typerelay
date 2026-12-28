import hashlib
import json
import os
import pathlib
import subprocess
import tempfile
import unittest


class LinuxUpgradeQATests(unittest.TestCase):
    def test_tui_reopens_on_a_fresh_socket_and_cleans_up(self):
        guest = pathlib.Path(__file__).resolve().parents[1] / "linux-upgrade-qa" / "guest.sh"
        tui_test = guest.read_text().split("\ntest_tui() (", 1)[1].split("\ntest_profile() (", 1)[0]
        mock_commands = r"""
fail() { printf '%s\n' "$*" >&2; exit 1; }
sleep() { :; }
timeout() { printf '{{key:tab}}\n' > "${@: -1}"; }
tmux() {
    local socket=$4 command=$5
    case $command in
        new-session|kill-server) printf '%s %s\n' "$command" "${socket##*/}" ;;
        capture-pane) printf '%s\n' 'upgrade-qa qa-upgrade Upgrade fixture survives. Tab key {{key:tab}} TUI exited 0' ;;
        send-keys) ;;
        *) return 1 ;;
    esac
    [[ $command != new-session || ${socket##*/} != "$FAIL_SOCKET" ]]
}
"""
        expected = ["new-session tmux-initial.sock", "kill-server tmux-initial.sock",
                    "new-session tmux-reopened.sock", "kill-server tmux-reopened.sock"]
        for fail_socket in ("", "tmux-reopened.sock"):
            with self.subTest(fail_socket=fail_socket), tempfile.TemporaryDirectory() as home:
                result = subprocess.run(
                    ["bash", "-eu"],
                    input=f"{mock_commands}\ntest_tui() ({tui_test}\ntest_tui\n",
                    env=dict(os.environ, HOME=home, FAIL_SOCKET=fail_socket),
                    capture_output=True,
                    text=True,
                    timeout=10,
                )
                self.assertEqual(result.returncode, int(bool(fail_socket)), result.stderr)
                calls = [line for line in result.stdout.splitlines()
                         if line.startswith(("new-session ", "kill-server "))]
                self.assertEqual(calls, expected)
                if fail_socket:
                    self.assertIn("Could not start reopened TUI session.", result.stderr)
                else:
                    self.assertIn("TUI F11 Tab key saved and reopened successfully", result.stdout)

    def test_rejects_candidate_before_touching_guests(self):
        runner = pathlib.Path(__file__).resolve().parents[1] / "linux-upgrade-qa" / "run.mjs"
        with tempfile.TemporaryDirectory() as directory:
            root = pathlib.Path(directory)
            cache = root / "guest-cache"
            packages = []
            for kind, extension in (("appimage", "AppImage"), ("deb", "deb"), ("rpm", "rpm")):
                path = root / f"TypeRelay.{extension}"
                path.write_bytes(b"candidate")
                packages.append(dict(
                    target=f"linux-x86_64-{kind}",
                    name=path.name,
                    filePath=str(path),
                    sha256=hashlib.sha256(b"candidate").hexdigest(),
                ))

            duplicate = [packages[0], packages[1], packages[1]]
            changed = [dict(packages[0], sha256="0" * 64), *packages[1:]]
            for candidate, message in ((duplicate, "repeated"), (changed, "does not match")):
                with self.subTest(message=message):
                    result = subprocess.run(
                        ["node", runner],
                        input=json.dumps(dict(version="1.4.4", packages=candidate)),
                        env=dict(os.environ, TYPERELAY_LINUX_QA_DIR=str(cache)),
                        capture_output=True,
                        text=True,
                        timeout=10,
                    )
                    self.assertNotEqual(result.returncode, 0)
                    self.assertIn(message, result.stderr)
                    self.assertFalse(cache.exists())
