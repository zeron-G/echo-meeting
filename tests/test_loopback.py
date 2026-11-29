from importlib.util import find_spec
from pathlib import Path
import sys
import unittest

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "py"))


@unittest.skipUnless(find_spec("pyaudiowpatch"), "Windows WASAPI package is required")
class LoopbackTests(unittest.TestCase):
    def test_quiet_playback_is_usable_when_mixed_with_microphone(self):
        from echo_loopback import normalize_loopback

        source = np.tile([110.0, -110.0], 320)
        gain = 1.0
        for _ in range(12):
            samples, gain = normalize_loopback(source, gain)
        mixed_peak = np.max(np.abs(samples)) / 2
        self.assertGreater(mixed_peak, 220)

    def test_normalizer_preserves_silence_and_does_not_clip_large_peaks(self):
        from echo_loopback import normalize_loopback

        samples, gain = normalize_loopback(np.zeros(640), 20.0)
        self.assertFalse(np.any(samples))
        self.assertEqual(gain, 20.0)
        samples, _ = normalize_loopback(np.array([32200.0, -32000.0]), gain)
        self.assertLessEqual(np.max(np.abs(samples.astype(np.int32))), 31000)
