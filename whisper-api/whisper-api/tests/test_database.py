import os
import tempfile
import unittest
from unittest.mock import patch

import database


class TranscriptionDatabaseTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temp_dir = tempfile.TemporaryDirectory()
        self.environment = patch.dict(
            os.environ,
            {"TRANSCRIPTIONS_DB_PATH": os.path.join(self.temp_dir.name, "transcriptions.sqlite3")},
        )
        self.environment.start()
        database.initialize_database()

    def tearDown(self) -> None:
        self.environment.stop()
        self.temp_dir.cleanup()

    def test_save_update_list_and_delete_transcription(self) -> None:
        saved = database.save_transcription(
            recording_id="recording-1",
            title="Call",
            session_id="part1",
            recorded_at=123,
            language="es",
            language_probability=0.98,
            duration_seconds=12.5,
            text="First transcript",
        )
        self.assertEqual(saved["text"], "First transcript")
        self.assertNotIn("audio", saved)

        updated = database.save_transcription(
            recording_id="recording-1",
            title="Call",
            session_id="part1",
            recorded_at=123,
            language="es",
            language_probability=0.99,
            duration_seconds=12.5,
            text="Updated transcript",
        )
        items, total = database.list_transcriptions(limit=20, offset=0)
        self.assertEqual(total, 1)
        self.assertEqual(len(items), 1)
        self.assertEqual(updated["id"], saved["id"])
        self.assertEqual(items[0]["text"], "Updated transcript")

        self.assertTrue(database.delete_transcription(saved["id"]))
        self.assertFalse(database.delete_transcription(saved["id"]))
        self.assertEqual(database.list_transcriptions(limit=20, offset=0), ([], 0))


if __name__ == "__main__":
    unittest.main()