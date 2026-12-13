"""Check the portable Python files used for a remote or container worker."""

from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest


WORKERS = Path(__file__).resolve().parents[2] / "workers"


class WorkerDistributionTest(unittest.TestCase):
    def test_runtime_modules_start_without_the_repository_or_site_packages(self):
        modules = [p for p in WORKERS.glob("*.py") if not p.name.startswith("test_")]
        dockerfile = (WORKERS / "Dockerfile").read_text(encoding="utf-8")
        with tempfile.TemporaryDirectory() as root:
            for module in modules:
                # Every module distributed by the Linux instructions must also
                # be present in the explicit COPY list of the production image.
                self.assertIn(f"workers/{module.name} /opt/agat/{module.name}", dockerfile)
                shutil.copyfile(module, Path(root, module.name))
            result = subprocess.run(
                [sys.executable, "-B", "-E", "-S", "agat_worker.py", "--help"],
                cwd=root, timeout=15, capture_output=True, text=True,
            )
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertIn("--coordinator", result.stdout)


if __name__ == "__main__":
    unittest.main()
