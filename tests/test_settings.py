"""設定：.env 解析、環境變數覆寫與型別轉換。"""
import os
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import paths  # noqa: F401  先設好模組路徑
from settings import MissingKey, _load_dotenv, secret, setting, system


class SettingsTest(unittest.TestCase):
    @mock.patch.dict(os.environ)   # 測試設的環境變數，結束後還原
    def test_settings(self):
        with tempfile.TemporaryDirectory() as d:
            p = Path(d) / ".env"
            p.write_text('\ufeff# 註解\nSETTINGS_TEST_A = "x y"\n\nSETTINGS_TEST_B=1=2\n', encoding="utf-8")
            _load_dotenv(p)
        assert os.environ["SETTINGS_TEST_A"] == "x y" and os.environ["SETTINGS_TEST_B"] == "1=2"
        # 缺金鑰是可以接住的錯誤：不能讓一個請求把整個伺服器關掉
        with self.assertRaises(MissingKey):
            secret("SETTINGS_TEST_NONE")
        # 系統設定只在 .env／環境變數：沒設用程式裡的預設，型別跟著預設值
        assert system("SETTINGS_TEST_PORT", 8000) == 8000
        os.environ["SETTINGS_TEST_PORT"] = "9000"
        assert system("SETTINGS_TEST_PORT", 8000) == 9000
        os.environ["DEFAULTS_MEAL_MIN"] = "120"
        assert setting("defaults", "meal_min") == 120


if __name__ == "__main__":
    unittest.main()
