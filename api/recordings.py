"""AI 回應錄音（D021）：錄下真的回應，展示時照樣重播，不呼叫 Gemini 與 TDX。

.env 兩個開關（每次請求都重讀，改了不用重開後端）：
    MOCK=true（預設）            重播 offline-data/recordings.json；沒錄到就明說，不連任何服務
    MOCK=false、RECORD=true      照常呼叫，並把 /parse、/agent、/agent/{id}/answer 的回應存進去
"""
import json
import os
import re
from datetime import datetime, timezone
from pathlib import Path

from settings import live_system

DATA = Path(__file__).parent.parent / "offline-data"
FILE = DATA / "recordings.json"
EXAMPLES = DATA / "demo_sentences.json"
PATHS = re.compile(r"/parse|/agent|/agent/[^/]+/answer")
NOT_RECORDED = "Demo 模式只能重播錄好的查詢，這個沒有錄到；請點右邊的範例"


def mode():
    if live_system("MOCK", "true").lower() != "false":
        return "mock"
    return "record" if live_system("RECORD", "false").lower() == "true" else "real"


def entries():
    return json.loads(FILE.read_text(encoding="utf-8"))["entries"] if FILE.exists() else []


def key(path, body):
    """同一個請求 → 同一把鑰匙；欄位順序不影響，offline 不算在請求裡。"""
    return path, json.dumps({k: v for k, v in body.items() if k != "offline"}, sort_keys=True, ensure_ascii=False)


def replay(path, body):
    """錄到的回應，加上 replayed 與錄音時間（追問的「明天」要從錄音那天算）；沒錄到回 None。"""
    hit = next((e for e in reversed(entries()) if key(e["path"], e["body"]) == key(path, body)), None)
    return hit and {**hit["response"], "replayed": True, "recorded_at": hit.get("at")}


def save(path, body, response):
    """同一個請求只留最新一筆；先寫暫存檔再改名，避免寫到一半壞掉。"""
    at = datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")
    kept = [e for e in entries() if key(e["path"], e["body"]) != key(path, body)]
    tmp = FILE.with_suffix(".tmp")
    tmp.write_text(json.dumps({"entries": [*kept, {"path": path, "body": body, "response": response, "at": at}]},
                              ensure_ascii=False, indent=1), encoding="utf-8")
    os.replace(tmp, FILE)


def examples(mode):
    """畫面右邊的範例句；Demo 模式只給有錄音的。"""
    sentences = json.loads(EXAMPLES.read_text(encoding="utf-8"))["sentences"]
    if mode != "mock":
        return sentences
    recorded = {e["body"]["text"] for e in entries() if e["path"] == "/parse"}
    return [s for s in sentences if s["text"] in recorded]
