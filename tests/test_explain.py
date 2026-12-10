"""推薦說明的事實查核。不呼叫 Gemini 與 TDX。"""
import os
import unittest

import paths  # noqa: F401  先設好模組路徑
import explain as module  # noqa: E402
from explain import Explanations, Item, explain, facts, template, verify


class ExplainTest(unittest.TestCase):
    def test_explain(self):
        route = {"sections": [{"type": "pedestrian", "travelSummary": {"duration": 60}},
                              {"type": "transit", "departure": {"time": "2026-11-20T19:01:00", "place": {}},
                               "arrival": {"place": {"name": "中正國小(專用道)"}}, "transport": {"name": "309"}},
                              {"type": "pedestrian", "travelSummary": {"duration": 480}}],
                 "end_time": "2026-11-20T19:23:32", "transfers": 0, "travel_time": 1412, "total_price": 18}
        x = {"r": {"id": "R1", "name": "向上水餃", "price": [65, 65]}, "route": route,
             "quote": "【料理風味】它的湯頭是屬於那種很古早味的",
             "checks": {"預算": ("T", "65–65 元，在 300 元內"), "交通": ("T", "全程公車＋步行"), "營業": ("T", "19:23 到、20:53 吃完，22:00 打烊前")}}
        f = facts(x)
        assert f["評論引文"] == "它的湯頭是屬於那種很古早味的" and f["車程分鐘"] == 24
        t = template(f)
        assert t.startswith("向上水餃：影片提到「它的湯頭是屬於那種很古早味的」；走 1 分") and not verify(t, f), t   # 模板本身一定過查核

        ok = "向上水餃的湯頭「很古早味」，搭 309 約 24 分鐘、19:23 到店，每人 65 元在預算內。"
        assert verify(ok, f) == ""
        assert "數字不在紀錄中" in verify("搭 309 約 20 分鐘就到", f)            # 模型自己四捨五入
        assert "中文數字" in verify("每人六十五元", f)
        assert "引號內容" in verify("影片說「有包廂適合慶生」", f)                # 編造引文
        assert "長度" in verify("好" * 200, f)

        # 生成與退回：換掉 gemini_json
        real, key = module.gemini_json, os.environ.get("GEMINI_API_KEY")
        os.environ["GEMINI_API_KEY"] = key or "test"
        y = {**x, "r": {**x["r"], "id": "R2"}}
        module.gemini_json = lambda *a: Explanations(items=[Item(id="R1", text=ok), Item(id="R2", text="搭 309 只要 5 分鐘")])
        notes = explain([x, y], "古早味")
        assert x["explanation_source"] == "llm" and x["explanation"] == ok
        assert y["explanation_source"] == "template" and "1 間" in notes[0]
        module.gemini_json = lambda *a: (_ for _ in ()).throw(RuntimeError("503"))
        notes = explain([x], "古早味")
        assert x["explanation_source"] == "template" and "生成失敗" in notes[0]
        assert explain([x], "古早味", use_llm=False) == [] and x["explanation_source"] == "template"
        module.gemini_json = real
        if key is None:
            os.environ.pop("GEMINI_API_KEY")


if __name__ == "__main__":
    unittest.main()
