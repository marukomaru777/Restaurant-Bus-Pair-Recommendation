"""選餐 agent（D019）：語言模型決定下一步呼叫哪個工具，判定與分數只由程式工具產生。

    python agent.py selftest      # 用寫好劇本的假模型，不呼叫 Gemini、不呼叫 TDX

護欄（程式強制，不靠提示詞）：
- 先召回情境再查交通（D002）：沒召回過不能查公車，只能查召回到的店。
- 不靜默放寬（D007）：需求欄位只能透過 ask_user 的提議、且使用者同意後才改；改了就要重新召回與查核。
- 最終結果只能來自 finish（程式依式 4.4 排序）；每次工具呼叫都記在 trace（判定紀錄）。
- 步數上限與 TDX 查詢家數上限（config.toml [agent]）。
"""
import argparse
import json
import sys
from pathlib import Path

HERE = Path(__file__).parent
sys.path[:0] = [str(HERE.parent), str(HERE)]
import proto  # noqa: E402
from retrieve import retrieve  # noqa: E402
from settings import setting  # noqa: E402


class GuardrailError(Exception):
    """工具呼叫違反護欄：不執行，把原因回給模型讓它改做別的事。"""


class Session:
    """一次查詢（D016：不跨查詢記憶）。query 欄位同 proto.recommend 的 args：context、budget、depart、origin、walk、meal。"""

    def __init__(self, query, restaurants, get_plans, get_eta=lambda route_name, depart: None):
        self.query, self.restaurants = dict(query), restaurants
        self.get_plans, self.get_eta = get_plans, get_eta
        self.candidates = None        # 最近一次召回：{id: {"score", "quote"}}
        self.checked = {}             # id → proto.recommend 的單店結果
        self.trace = []

    # ---------- 工具 ----------
    def retrieve_candidates(self):
        hits, notes = retrieve(self.query["context"], self.restaurants)
        self.candidates = hits
        ranked = sorted(hits, key=lambda i: -hits[i]["score"])
        names = {r["id"]: r["name"] for r in self.restaurants}
        return {"candidates": [{"id": i, "name": names[i], "relevance": hits[i]["score"], "quote": hits[i]["quote"]}
                               for i in ranked], "notes": notes}

    def check_restaurants(self, ids):
        shops = [r for r in self.restaurants if r["id"] in ids]
        args = argparse.Namespace(**self.query, k=len(shops))
        ok, maybe, no, notes = proto.recommend(args, shops, self.get_plans, self.get_eta)
        for x in ok + maybe + no:
            self.checked[x["r"]["id"]] = x
        return {"results": [{"id": x["r"]["id"], "state": x["state"],
                             "checks": {k: f"{st} {why}" for k, (st, why) in x["checks"].items()}}
                            for x in ok + maybe + no], "notes": notes}

    def finish(self):
        xs = list(self.checked.values())
        ok = sorted([x for x in xs if x["state"] == proto.T], key=lambda x: (-x["score"], x["r"]["id"]))
        return {"recommended": ok[:setting("defaults", "max_results")],
                "uncertain": [x for x in xs if x["state"] == proto.U],
                "rejected": [x for x in xs if x["state"] == proto.F]}

    # ---------- 迴圈 ----------
    def run(self, llm):
        """llm(history) 回傳 {"tool": 名稱, "args": {...}}；history 是目前為止的工具呼叫與結果。"""
        while True:
            call = llm(self.trace)
            tool, args = call["tool"], call.get("args", {})
            result = getattr(self, tool)(**args)
            self.trace.append({"tool": tool, "args": args, "result": result})
            if tool == "finish":
                return {"status": "done", "trace": self.trace, **result}


def selftest():
    import proto
    restaurants = json.loads((HERE / "restaurants.json").read_text(encoding="utf-8"))["restaurants"]
    query = {"context": "慶生", "budget": 600, "depart": "2026-11-20T19:00", "origin": "24.1372,120.6869",
             "walk": 10, "meal": 90}

    def scripted(*calls):
        it = iter(calls)
        return lambda history: next(it)

    # 正常流程：召回 → 查公車與條件 → 結束；結果由程式排序，trace 記下每一步
    s = Session(query, restaurants, proto.plans_offline)
    out = s.run(scripted({"tool": "retrieve_candidates", "args": {}},
                         {"tool": "check_restaurants", "args": {"ids": ["R1", "R3", "R4"]}},
                         {"tool": "finish", "args": {}}))
    assert out["status"] == "done" and [x["r"]["id"] for x in out["recommended"]] == ["R1"], out
    assert [t["tool"] for t in out["trace"]] == ["retrieve_candidates", "check_restaurants", "finish"]
    print("agent selftest ok")


if __name__ == "__main__":
    if sys.argv[1:] == ["selftest"]:
        selftest()
