"""統一設定入口：所有程式都從這裡拿設定，不要自己讀檔或讀環境變數。

分兩類：
    .env（不進 git，範本 .env.example）：金鑰與系統本身的設定（mock 開關、後端位址、主機、埠）
    config.toml（進 git）：呼叫 API 時傳的參數與演算法參數（TDX 網址與呼叫間隔、預設值、排序權重、召回、Gemini 模型、agent 上限）
環境變數優先於 .env（部署到 AWS 時在平台上設定同名變數）。

用法：
    from settings import secret, setting, system
    secret("TDX_CLIENT_ID")                 # 金鑰：只從環境變數／.env 讀，沒有就丟 MissingKey
    system("API_PORT", 8000)                # 系統設定：環境變數／.env，沒設用預設
    setting("defaults", "meal_min")         # API 參數：config.toml，可用環境變數 DEFAULTS_MEAL_MIN 臨時覆寫
"""
import os
import tomllib
from contextvars import ContextVar
from pathlib import Path
from typing import NamedTuple

ROOT = Path(__file__).parent.parent   # repo 根目錄：.env、config.toml 放這裡


def _read_dotenv(path=ROOT / ".env"):
    """KEY=VALUE 一行一個；# 開頭為註解。"""
    out = {}
    if not path.exists():
        return out
    for line in path.read_text(encoding="utf-8-sig").splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        out[key.strip()] = value.strip().strip('"').strip("'")
    return out


def _load_dotenv(path=ROOT / ".env"):
    """把 .env 放進環境變數；不覆寫已存在的。"""
    for key, value in _read_dotenv(path).items():
        os.environ.setdefault(key, value)


_from_platform = set(os.environ)   # 啟動時就有的環境變數，優先於 .env
_load_dotenv()
_config = tomllib.loads((ROOT / "config.toml").read_text(encoding="utf-8"))


class MissingKey(Exception):
    """沒設定金鑰。"""


def secret(name):
    value = os.environ.get(name, "").strip()
    if not value:
        raise MissingKey(f"缺少 {name}：請在 {ROOT / '.env'} 加一行 {name}=...（格式見 .env.example）")
    return value


class GeminiUser(NamedTuple):
    key: str = ""     # 使用者自己的 API key；空的用伺服器的
    model: str = ""   # 使用者選的模型；空的用 config.toml 的


gemini_user = ContextVar("gemini_user", default=GeminiUser())   # 只在那一次請求有效，不寫進檔案、log 或 SESSIONS


def gemini_key():
    """這次請求要用的 Gemini API key：使用者自己的優先，沒有才用伺服器的。"""
    return gemini_user.get().key or secret("GEMINI_API_KEY")


def has_gemini_key():
    return bool(gemini_user.get().key or os.environ.get("GEMINI_API_KEY"))


def system(name, default):
    value = os.environ.get(name, "").strip()
    return type(default)(value) if value else default


def live_system(name, default):
    """同 system，但每次都重讀 .env：改了不用重開後端（MOCK、RECORD 用）。"""
    value = (os.environ if name in _from_platform else _read_dotenv()).get(name, "").strip()
    return value or default


def setting(section, key):
    env = os.environ.get(f"{section}_{key}".upper())
    default = _config[section][key]
    return type(default)(env) if env is not None else default
