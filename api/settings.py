"""統一設定入口：所有程式都從這裡拿設定，不要自己讀檔或讀環境變數。

分兩類：
    .env（不進 git，範本 .env.example）：金鑰與系統本身的設定（mock 開關、後端位址、主機、埠）
    config.toml（進 git）：呼叫 API 時傳的參數與演算法參數（TDX 網址與呼叫間隔、預設值、排序權重、召回、Gemini 模型、agent 上限）
環境變數優先於 .env（部署到 AWS 時在平台上設定同名變數）。

用法：
    from settings import secret, setting, system
    secret("TDX_CLIENT_ID")                 # 金鑰：只從環境變數／.env 讀，沒有就結束
    system("API_PORT", 8000)                # 系統設定：環境變數／.env，沒設用預設
    setting("defaults", "meal_min")         # API 參數：config.toml，可用環境變數 DEFAULTS_MEAL_MIN 臨時覆寫
"""
import os
import sys
import tomllib
from pathlib import Path

ROOT = Path(__file__).parent.parent   # repo 根目錄：.env、config.toml 放這裡


def _load_dotenv(path=ROOT / ".env"):
    """KEY=VALUE 一行一個；# 開頭為註解。不覆寫已存在的環境變數。"""
    if not path.exists():
        return
    for line in path.read_text(encoding="utf-8-sig").splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        os.environ.setdefault(key.strip(), value.strip().strip('"').strip("'"))


_load_dotenv()
_config = tomllib.loads((ROOT / "config.toml").read_text(encoding="utf-8"))


def secret(name):
    value = os.environ.get(name, "").strip()
    if not value:
        sys.exit(f"缺少 {name}：請在 {ROOT / '.env'} 加一行 {name}=...（格式見 .env.example）")
    return value


def system(name, default):
    value = os.environ.get(name, "").strip()
    return type(default)(value) if value else default


def setting(section, key):
    env = os.environ.get(f"{section}_{key}".upper())
    default = _config[section][key]
    return type(default)(env) if env is not None else default


if __name__ == "__main__":
    # 自我檢查：.env 解析、環境變數覆寫與型別轉換
    import tempfile
    with tempfile.TemporaryDirectory() as d:
        p = Path(d) / ".env"
        p.write_text('﻿# 註解\nSETTINGS_TEST_A = "x y"\n\nSETTINGS_TEST_B=1=2\n', encoding="utf-8")
        _load_dotenv(p)
    assert os.environ["SETTINGS_TEST_A"] == "x y" and os.environ["SETTINGS_TEST_B"] == "1=2"
    # 系統設定只在 .env／環境變數：沒設用程式裡的預設，型別跟著預設值
    assert system("SETTINGS_TEST_PORT", 8000) == 8000
    os.environ["SETTINGS_TEST_PORT"] = "9000"
    assert system("SETTINGS_TEST_PORT", 8000) == 9000
    os.environ["DEFAULTS_MEAL_MIN"] = "120"
    assert setting("defaults", "meal_min") == 120
    print("settings selftest ok")
