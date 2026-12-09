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
import graph  # noqa: E402
import proto  # noqa: E402
from retrieve import retrieve  # noqa: E402
from settings import setting  # noqa: E402


class GuardrailError(Exception):
    """工具呼叫違反護欄：不執行，把原因回給模型讓它改做別的事。"""


TOOLS = ("retrieve_candidates", "get_evidence", "check_restaurants", "ask_user", "finish")
ADJUSTABLE = ("context", "budget", "depart", "walk", "meal")   # 使用者同意後 agent 可以改的需求欄位


class Session:
    """一次查詢（D016：不跨查詢記憶）。query 欄位同 proto.recommend 的 args：context、budget、depart、origin、walk、meal。"""

    def __init__(self, query, restaurants, get_plans, get_eta=lambda route_name, depart: None):
        self.query, self.restaurants = dict(query), restaurants
        self.get_plans, self.get_eta = get_plans, get_eta
        self.candidates = None        # 最近一次召回：{id: {"score", "quote"}}
        self.checked = {}             # id → proto.recommend 的單店結果
        self.trace = []
        self.pending = None           # 等使用者回答的 ask_user
        self.graph = graph.build(restaurants)

    # ---------- 工具 ----------
    def retrieve_candidates(self):
        hits, notes = retrieve(self.query["context"], self.restaurants)
        self.candidates = hits
        ranked = sorted(hits, key=lambda i: -hits[i]["score"])
        names = {r["id"]: r["name"] for r in self.restaurants}
        return {"candidates": [{"id": i, "name": names[i], "relevance": hits[i]["score"], "quote": hits[i]["quote"]}
                               for i in ranked], "notes": notes}

    def get_evidence(self, restaurant_id):
        """沿證據圖譜取一間店的評論片段（支持與反證）、面向、情境標籤與來源影片。"""
        return {"evidence": graph.evidence(self.graph, restaurant_id)}

    def check_restaurants(self, ids):
        if self.candidates is None:
            raise GuardrailError("要先 retrieve_candidates 召回情境相符的店，才能查交通（D002）")
        if bad := [i for i in ids if i not in self.candidates]:
            raise GuardrailError(f"{bad} 不在這次召回的候選裡，不能查（D002）")
        if len(set(self.checked) | set(ids)) > setting("agent", "max_checks"):
            raise GuardrailError(f"一次查詢最多查 {setting('agent', 'max_checks')} 家公車（TDX 每分鐘 5 次），請用已查的結果 finish")
        shops = [r for r in self.restaurants if r["id"] in ids]
        args = argparse.Namespace(**self.query, k=len(shops))
        ok, maybe, no, notes = proto.recommend(args, shops, self.get_plans, self.get_eta, hits=self.candidates)
        for x in ok + maybe + no:
            self.checked[x["r"]["id"]] = x
        return {"results": [{"id": x["r"]["id"], "state": x["state"],
                             "checks": {k: f"{st} {why}" for k, (st, why) in x["checks"].items()}}
                            for x in ok + maybe + no], "notes": notes}

    def ask_user(self, question, options=(), proposal=None):
        """補問或提出替代方案。proposal＝{"field", "value"}：使用者同意後才套用（D007）。"""
        if proposal and proposal.get("field") not in ADJUSTABLE:
            raise GuardrailError(f"只能提議修改 {ADJUSTABLE}，不能改 {proposal.get('field')}")
        self.pending = {"question": question, "options": list(options), "proposal": proposal}
        return {"asked": True}

    def answer(self, text, accept=None):
        """使用者回答 ask_user。accept=True 表示同意 proposal：套用並清掉召回與查核結果，要重做。"""
        proposal, applied = (self.pending or {}).get("proposal"), False
        if proposal and accept:
            self.query[proposal["field"]] = proposal["value"]
            self.candidates, self.checked, applied = None, {}, True
        self.trace.append({"tool": "user_answer", "args": {"text": text, "accept": accept},
                           "result": {"applied": applied, "query": dict(self.query)}})
        self.pending = None

    def finish(self):
        if not self.checked:
            raise GuardrailError("還沒有查核任何餐廳，不能結束；請先 check_restaurants，或用 ask_user 請使用者調整需求")
        return self.results()

    def results(self):
        xs = list(self.checked.values())
        ok = sorted([x for x in xs if x["state"] == proto.T], key=lambda x: (-x["score"], x["r"]["id"]))
        return {"recommended": ok[:setting("defaults", "max_results")],
                "uncertain": [x for x in xs if x["state"] == proto.U],
                "rejected": [x for x in xs if x["state"] == proto.F]}

    # ---------- 迴圈 ----------
    def run(self, llm):
        """llm(history) 回傳 {"tool": 名稱, "args": {...}}；history 是目前為止的工具呼叫與結果。"""
        while len(self.trace) < setting("agent", "max_steps"):
            call = llm(self.trace)
            tool, args = call["tool"], call.get("args", {})
            try:
                if tool not in TOOLS:
                    raise GuardrailError(f"沒有 {tool} 這個工具，可用：{', '.join(TOOLS)}")
                result = getattr(self, tool)(**args)
            except GuardrailError as e:
                self.trace.append({"tool": tool, "args": args, "error": str(e)})
                continue
            self.trace.append({"tool": tool, "args": args, "result": result})
            if tool == "finish":
                return {"status": "done", "trace": self.trace, **result}
            if tool == "ask_user":
                return {"status": "asking", "trace": self.trace, **self.pending}
        return {"status": "step_limit", "trace": self.trace, **self.results()}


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
    # 只查部分候選時，情境分數仍是整批召回時的分數（BM25 的 IDF 不能因查核子集合而改變）
    s = Session(query, restaurants, proto.plans_offline)
    hits = s.retrieve_candidates()["candidates"]
    s.check_restaurants(["R1"])
    assert s.checked["R1"]["rel"] == next(h["relevance"] for h in hits if h["id"] == "R1")
    # 一次查詢最多查 max_checks 家公車（TDX 頻率限制）
    s.checked = {f"X{i}": None for i in range(setting("agent", "max_checks"))}
    try:
        s.check_restaurants(["R3"])
        raise AssertionError("超過 max_checks 應該被擋")
    except GuardrailError:
        pass
    # 取證據走圖譜（D020）：片段、支持或反證、來源
    s = Session(query, restaurants, proto.plans_offline)
    s.retrieve_candidates()
    ev = s.get_evidence("R1")["evidence"]
    assert ev[0]["text"] == "包廂很適合慶生，店家會幫忙準備蛋糕" and ev[0]["stance"] == "支持"
    # 護欄：沒召回就查公車、查沒召回到的店、沒查過就結束、不存在的工具 → 不執行，把錯誤回給模型
    s = Session(query, restaurants, proto.plans_offline)
    out = s.run(scripted({"tool": "check_restaurants", "args": {"ids": ["R1"]}},
                         {"tool": "retrieve_candidates", "args": {}},
                         {"tool": "check_restaurants", "args": {"ids": ["R2"]}},     # R2 沒被「慶生」召回
                         {"tool": "finish", "args": {}},
                         {"tool": "rm_rf", "args": {}},
                         {"tool": "check_restaurants", "args": {"ids": ["R1"]}},
                         {"tool": "finish", "args": {}}))
    errors = [t for t in out["trace"] if "error" in t]
    assert [t["tool"] for t in errors] == ["check_restaurants", "check_restaurants", "finish", "rm_rf"], out["trace"]
    assert out["status"] == "done" and [x["r"]["id"] for x in out["recommended"]] == ["R1"]
    # 補問與替代方案（D007、D019）：agent 只能提議，使用者同意才改需求；改了之後要重新召回與查核
    s = Session(query, restaurants, proto.plans_offline)
    llm = scripted({"tool": "retrieve_candidates", "args": {}},
                   {"tool": "ask_user", "args": {"question": "改 19:15 出發？", "options": ["好", "不要"],
                                                 "proposal": {"field": "depart", "value": "2026-11-20T19:15"}}})
    out = s.run(llm)
    assert out["status"] == "asking" and out["question"] == "改 19:15 出發？" and out["options"] == ["好", "不要"]
    s.answer("不要", accept=False)
    assert s.query["depart"] == "2026-11-20T19:00" and s.candidates is not None
    s.pending = {"question": "q", "options": [], "proposal": {"field": "depart", "value": "2026-11-20T19:15"}}
    s.answer("好", accept=True)
    assert s.query["depart"] == "2026-11-20T19:15" and s.candidates is None and s.checked == {}
    assert [t["tool"] for t in s.trace[-2:]] == ["user_answer", "user_answer"] and s.trace[-1]["result"]["applied"]
    # 不能提議改不存在或不允許的欄位（例如偷改出發地以外的內部設定）
    s.pending = None
    out = s.run(scripted({"tool": "ask_user", "args": {"question": "q", "proposal": {"field": "k", "value": 99}}},
                         {"tool": "ask_user", "args": {"question": "從哪裡出發？"}}))
    assert "error" in s.trace[-2] and out["status"] == "asking" and out["proposal"] is None
    # 步數上限：模型一直不結束 → 停下來，仍回傳目前已查證的結果
    s = Session(query, restaurants, proto.plans_offline)
    out = s.run(lambda history: {"tool": "retrieve_candidates", "args": {}})
    assert out["status"] == "step_limit" and len(out["trace"]) == setting("agent", "max_steps")
    print("agent selftest ok")


if __name__ == "__main__":
    if sys.argv[1:] == ["selftest"]:
        selftest()
