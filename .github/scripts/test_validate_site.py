import importlib.util
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

VALIDATOR = Path(__file__).with_name("validate-site.py")
spec = importlib.util.spec_from_file_location("validate_site", VALIDATOR)
validator = importlib.util.module_from_spec(spec)
spec.loader.exec_module(validator)


class SiteValidationTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)

    def write(self, name, text):
        target = self.root / name
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(text, encoding="utf-8")

    def test_valid_nested_links_and_module_scripts(self):
        self.write("index.html", '<html><a href="/games/demo.html?mode=1#score">Play</a></html>')
        self.write("games/demo.html", """
            <a href="../index.html">Home</a>
            <script type="module">import { value } from "../js/code.mjs";</script>
            <script type="application/json">{"data":true}</script>
            <a href="https://example.com/games/not-local.html">External</a>
        """)
        self.write("js/code.mjs", "export const value = 1;")
        self.assertEqual(validator.site_issues(self.root), set())

    def test_new_missing_target_and_inline_or_external_js_errors(self):
        self.write("index.html", '<html><a href="games/deleted.html">Play</a></html>')
        self.write("games/demo.html", '<script type="text/javascript; charset=utf-8">const = 2;</script>')
        self.write("js/broken.js", "const broken = ;")
        self.assertEqual(validator.site_issues(self.root), {
            ("index.html", "missing local target games/deleted.html"),
            ("games/demo.html", "invalid inline JavaScript #1"),
            ("js/broken.js", "invalid JavaScript"),
        })

    def test_existing_regression_is_allowed_but_new_one_fails_validation(self):
        self.write("before/index.html", '<html><a href="games/old.html">Existing</a></html>')
        self.write("after/index.html", '<html><a href="games/old.html">Existing</a></html>')

        def compare():
            return subprocess.run(
                [sys.executable, str(VALIDATOR), str(self.root / "before"), str(self.root / "after")],
                capture_output=True, check=False,
            )

        self.assertEqual(compare().returncode, 0)
        self.write("after/games/new.html", '<a href="/css/missing.css">Broken</a>')
        result = compare()
        self.assertEqual(result.returncode, 1)
        self.assertIn(b"games/new.html", result.stderr)

    def test_staged_patch_checks_paths_before_publish(self):
        def git(*args):
            subprocess.run(["git", *args], cwd=self.root, capture_output=True, check=True)

        def check_staged():
            return subprocess.run(
                [sys.executable, str(VALIDATOR), "--staged"],
                cwd=self.root, capture_output=True, check=False,
            )

        git("init")
        self.write("index.html", "<html>Site</html>")
        git("add", "index.html")
        self.assertEqual(check_staged().returncode, 0)
        self.write("games/.hidden", "Out of scope")
        git("add", "games/.hidden")
        self.assertEqual(check_staged().returncode, 1)
