import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import AsyncMock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "py"))

from echo_pipeline import RATE, media_chunks, wave_file
from echo_summarize import translate


class MediaTests(unittest.TestCase):
    def test_decoded_chunks_keep_monotonic_media_time_and_tail(self):
        pcm = b"\x01\x00" * (RATE * 2 + RATE // 2)
        with tempfile.TemporaryDirectory() as folder:
            source = Path(folder) / "meeting.wav"
            source.write_bytes(wave_file(pcm))
            chunks = list(media_chunks(str(source), seconds=1))
        self.assertEqual([start for start, _ in chunks], [0.0, 1.0, 2.0])
        self.assertEqual(b"".join(data for _, data in chunks), pcm)


class TranslationTests(unittest.IsolatedAsyncioTestCase):
    async def test_preserves_caption_ids_even_when_model_reorders_rows(self):
        payload = json.dumps({"rows": [{"id": 0, "text": "Hello"}, {"id": 1, "text": "你好"}]})
        response = '[{"id":1,"translation":"Hello"},{"id":0,"translation":"你好"}]'
        with patch("echo_summarize.ask", new=AsyncMock(return_value=response)):
            result = json.loads(await translate("test", payload))
        self.assertEqual({item["id"]: item["translation"] for item in result}, {0: "你好", 1: "Hello"})

    async def test_rejects_missing_and_duplicate_caption_ids(self):
        payload = json.dumps({"rows": [{"id": 0, "text": "One"}, {"id": 1, "text": "Two"}]})
        response = '[{"id":0,"translation":"一"},{"id":0,"translation":"二"}]'
        with patch("echo_summarize.ask", new=AsyncMock(return_value=response)):
            with self.assertRaisesRegex(ValueError, "Caption IDs"):
                await translate("test", payload)


if __name__ == "__main__":
    unittest.main()
