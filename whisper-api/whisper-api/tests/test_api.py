import os
import tempfile
import unittest
from types import SimpleNamespace
from unittest.mock import patch

from fastapi.testclient import TestClient

KEY = "test-key"


class FakeTranscriber:
    def transcribe_audio(self, audio_bytes, language, task):
        return "hola mundo", SimpleNamespace(language="es", language_probability=0.9876, duration=1.234)


class ApiTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temp_dir = tempfile.TemporaryDirectory()
        self.env = patch.dict(os.environ, {
            "TRANSCRIPTIONS_API_KEY": KEY,
            "TRANSCRIPTIONS_DB_PATH": os.path.join(self.temp_dir.name, "t.sqlite3"),
            "WHISPER_PRELOAD": "false",
        })
        self.env.start()
        import main
        from routes import transcribe
        self.transcribe = transcribe
        transcribe.get_transcriber.cache_clear()
        self.patch = patch.object(transcribe, "WhisperTranscriber", FakeTranscriber)
        self.patch.start()
        self.client = TestClient(main.app)
        self.client.__enter__()
        self.auth = {"Authorization": f"Bearer {KEY}"}

    def tearDown(self) -> None:
        self.client.__exit__(None, None, None)
        self.patch.stop()
        self.transcribe.get_transcriber.cache_clear()
        self.env.stop()
        self.temp_dir.cleanup()

    def post(self, headers=None, data=b"RIFFxxxx", **form):
        return self.client.post("/transcribe/", headers=headers or {}, files={"file": ("a.wav", data, "audio/wav")}, data=form)

    def test_auth_required(self):
        self.assertEqual(self.post().status_code, 401)
        self.assertEqual(self.post({"Authorization": "Bearer wrong"}).status_code, 401)
        self.assertEqual(self.client.get("/transcriptions/").status_code, 401)

    def test_missing_server_key_returns_503(self):
        with patch.dict(os.environ, {"TRANSCRIPTIONS_API_KEY": ""}):
            self.assertEqual(self.post(self.auth).status_code, 503)

    def test_transcribe_list_and_delete(self):
        response = self.post(self.auth, recording_id="r1", title="Call", session_id="part1", recorded_at="123")
        self.assertEqual(response.status_code, 200)
        body = response.json()
        self.assertEqual(body["text"], "hola mundo")
        self.assertEqual(body["id"], "r1")
        listing = self.client.get("/transcriptions/", headers=self.auth).json()
        self.assertEqual(listing["total"], 1)
        self.assertEqual(self.client.delete("/transcriptions/r1", headers=self.auth).status_code, 204)
        self.assertEqual(self.client.delete("/transcriptions/r1", headers=self.auth).status_code, 404)

    def test_retry_does_not_duplicate(self):
        self.post(self.auth, recording_id="r1")
        self.post(self.auth, recording_id="r1")
        self.assertEqual(self.client.get("/transcriptions/", headers=self.auth).json()["total"], 1)

    def test_validation_errors(self):
        self.assertEqual(self.post(self.auth, data=b"").status_code, 400)
        self.assertEqual(self.client.post("/transcribe/?language=xx", headers=self.auth,
                                          files={"file": ("a.wav", b"abc", "audio/wav")}).status_code, 400)
        self.assertEqual(self.client.post("/transcribe/?task=nope", headers=self.auth,
                                          files={"file": ("a.wav", b"abc", "audio/wav")}).status_code, 400)

    def test_too_large(self):
        with patch.object(self.transcribe, "MAX_UPLOAD_BYTES", 10):
            self.assertEqual(self.post(self.auth, data=b"x" * 11).status_code, 413)

    def test_internal_error_is_generic(self):
        class Boom(FakeTranscriber):
            def transcribe_audio(self, *a):
                raise RuntimeError("secret internal detail")
        self.transcribe.get_transcriber.cache_clear()
        with patch.object(self.transcribe, "WhisperTranscriber", Boom):
            response = self.post(self.auth)
        self.assertEqual(response.status_code, 500)
        self.assertNotIn("secret", response.text)


if __name__ == "__main__":
    unittest.main()
