#!/usr/bin/env python3
import runpy
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch


LOCAL_CHECK = (
    Path(__file__).resolve().parents[2] / 'experiments/named-runner-local/local-check.py'
)
ext4 = runpy.run_path(str(LOCAL_CHECK))['ext4']


class Ext4GeometryTest(unittest.TestCase):
    def assert_mkfs_backing_length(self, requested, expected):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            seed = root / 'seed'
            seed.mkdir()
            image = root / 'fixture.ext4'
            mkfs = root / 'mkfs'
            mkfs.write_text(
                f'#!{sys.executable}\n'
                'import sys\n'
                'from pathlib import Path\n'
                'image = Path(sys.argv[-1])\n'
                'image.with_suffix(".length").write_text(str(image.stat().st_size))\n'
            )
            mkfs.chmod(0o700)

            # The real ext4() creates a sparse backing file before starting the stub.
            with patch.dict(ext4.__globals__, MKFS=str(mkfs)):
                ext4(seed, image, 'APNR_TEST', requested, {'LC_ALL': 'C'})

            self.assertEqual(int(image.with_suffix('.length').read_text()), expected)

    def test_aligned_request_keeps_its_length(self):
        self.assert_mkfs_backing_length(16 * 1024**2, 16 * 1024**2)

    def test_non_sector_aligned_request_rounds_up(self):
        self.assert_mkfs_backing_length(2626213205, 2626215936)


if __name__ == '__main__':
    unittest.main()
