"""需求解析的程式後處理。不呼叫 Gemini 與 TDX。"""
from datetime import datetime
import unittest

import paths  # noqa: F401  先設好模組路徑
from parse import Parsed, call_with_fallback, finish, gemini_models


class ParseTest(unittest.TestCase):
    def test_parse(self):
        now = datetime(2026, 11, 19, 15, 0)   # 週四
        text = "明天晚上七點跟女友慶生，兩個人預算一千五"
        full = Parsed(context="慶生", context_quote="跟女友慶生", occasions=["慶生"], companions=["情侶"],
                      budget_amount=1500, budget_scope="整團", budget_quote="兩個人預算一千五", people=2, people_quote="兩個人",
                      depart_date="2026-11-20", depart_time="19:00", depart_quote="明天晚上七點")
        r = finish(full, text, now)
        # 情境可以有好幾個：同行對象帶出對應的場合（情侶→約會、朋友→朋友聚餐、家庭→家庭聚餐），重複的只留一個
        both = lambda **u: finish(full.model_copy(update=u), text, now)["request"].get("context")
        assert both(companions=["朋友"]) == "朋友聚餐、慶生"
        assert both(companions=["家庭"]) == "家庭聚餐、慶生"
        assert both(companions=["獨自"]) == "慶生"
        assert both(companions=["朋友"], context="聚餐", occasions=[]) == "朋友聚餐"   # 聚餐已經包含在朋友聚餐裡
        assert both(occasions=["商務", "慶生"], companions=[]) == "商務、慶生"
        assert both(context="", context_quote="", occasions=[]) == "約會"              # 只說跟女友吃飯
        assert r["ready"] and r["request"] == {"context": "約會、慶生", "budget": 750, "dine_at": "2026-11-20T19:00"}, r
        assert "換算每人 750" in r["notes"][0]

        # 奇怪的需求（不存在的料理、不是在找餐廳）：理解時就擋下，請使用者改；模型指的那段不在原句裡就不採用
        assert r["blocked"] is None
        mars = Parsed(context="火星料理", context_quote="火星料理", odd_quote="火星料理", budget_amount=500, budget_scope="每人", budget_quote="每人500元")
        b = finish(mars, "想吃火星料理，每人500元", now)
        assert "「火星料理」" in b["blocked"] and not b["ready"] and "context" not in b["request"] and b["questions"] == [], b
        assert finish(mars.model_copy(update={"odd_quote": "月球料理"}), "想吃火星料理，每人500元", now)["blocked"] is None

        # 話裡說不限預算：預算是 None（有給，不再追問）；沒說才問
        none = Parsed(context="約會", context_quote="約會")
        for said in ("約會，不限預算", "約會 預算不限", "約會，沒有預算限制"):
            r = finish(none, said, now)
            assert r["request"]["budget"] is None and [q["field"] for q in r["questions"]] == ["dine_at"], r
        assert "budget" not in finish(none, "約會", now)["request"]

        # 引文不在原句 → 欄位丟掉、改成補問（模型編造的不採用）
        r = finish(full.model_copy(update={"depart_quote": "後天中午"}), text, now)
        assert "dine_at" not in r["request"] and r["questions"][0]["field"] == "dine_at"

        # 整團但沒有人數 → 問人數；單位不明 → 問每人還是總共
        r = finish(full.model_copy(update={"people": None}), text, now)
        assert [q["field"] for q in r["questions"]] == ["people"]
        r = finish(full.model_copy(update={"budget_scope": "不明"}), text, now)
        assert "每人還是總共" in r["questions"][0]["question"]

        # 只有日期沒時刻、時間已過、什麼都沒說
        r = finish(full.model_copy(update={"depart_time": None}), text, now)
        assert r["questions"][0]["question"] == "11/20（週五）幾點用餐？"
        r = finish(full.model_copy(update={"depart_date": "2026-11-19", "depart_time": "12:00"}), text, now)
        assert "已經過了" in r["questions"][0]["question"]
        r = finish(Parsed(context="", context_quote=""), "隨便", now)
        assert [q["field"] for q in r["questions"]] == ["context", "budget", "dine_at"] and not r["ready"]

        # 補問附上 AI 的建議答案（使用者按「是」才採用）；模型沒給就不附
        r = finish(full.model_copy(update={"depart_time": None, "suggest_depart": "晚上七點"}), text, now)
        assert r["questions"][0] == {"field": "dine_at", "question": "11/20（週五）幾點用餐？", "suggestion": "晚上七點"}, r
        r = finish(full.model_copy(update={"people": None, "suggest_people": " 2個人 "}), text, now)
        assert r["questions"][0]["suggestion"] == "2個人"
        r = finish(Parsed(context="", context_quote="", suggest_budget="每人500元"), "隨便", now)
        assert [q.get("suggestion") for q in r["questions"]] == [None, "每人500元", None]

        # 只說「下午」「晚上」沒講幾點：模型自己補的時刻不採用，改成補問（D007）；回答「4點」接在後面就算有說
        vague = Parsed(context="咖啡廳", context_quote="去咖啡廳", budget_amount=300, budget_scope="每人", budget_quote="每人300元",
                       depart_date="2026-11-20", depart_time="14:00", depart_quote="明天下午")
        r = finish(vague, "明天下午要和朋友去咖啡廳\n每人300元", now)
        assert "dine_at" not in r["request"] and r["questions"][0]["question"] == "11/20（週五）幾點用餐？", r
        r = finish(vague.model_copy(update={"depart_time": "16:00"}), "明天下午要和朋友去咖啡廳\n每人300元\n4點", now)
        assert r["request"]["dine_at"] == "2026-11-20T16:00", r
        # 建議答案必須是答案，不能是反問（「下午幾點比較方便？」）；反問就改用模型自己猜的時刻當預測答案
        r = finish(vague.model_copy(update={"suggest_depart": "下午幾點比較方便？"}), "明天下午要和朋友去咖啡廳\n每人300元", now)
        assert r["questions"][0]["suggestion"] == "14:00", r
        r = finish(vague.model_copy(update={"suggest_depart": "下午三點"}), "明天下午要和朋友去咖啡廳\n每人300元", now)
        assert r["questions"][0]["suggestion"] == "下午三點", r

        # 出發地只提醒，不放進 request
        r = finish(full.model_copy(update={"origin_text": "臺中車站"}), text, now)
        assert "origin" not in r["request"] and "臺中車站" in r["notes"][-1]

        # 模型選擇：主模型忙線或額度用完 → 改用備援模型；其他錯誤不換模型
        def fake(fails):
            calls = []
            def call(model):
                calls.append(model)
                if model in fails:
                    raise RuntimeError(fails[model])
                return model
            return call, calls
        no_sleep = lambda s: None
        call, calls = fake({"main": "503 UNAVAILABLE"})
        assert call_with_fallback(call, ["main", "backup"], no_sleep) == "backup" and calls == ["main"] * 4 + ["backup"]
        call, calls = fake({"main": "429 GenerateRequestsPerDay"})
        assert call_with_fallback(call, ["main", "backup"], no_sleep) == "backup" and calls == ["main", "backup"]
        for error in ("504 DEADLINE_EXCEEDED", "404 NOT_FOUND"):   # 逾時、這把 key 不能用這個模型：不重試，直接換
            call, calls = fake({"main": error})
            assert call_with_fallback(call, ["main", "backup"], no_sleep) == "backup" and calls == ["main", "backup"]
        call, calls = fake({"main": "400 INVALID_ARGUMENT"})
        try:
            call_with_fallback(call, ["main", "backup"], no_sleep)
            raise AssertionError("400 不該換模型")
        except RuntimeError:
            assert calls == ["main"]
        assert gemini_models({"model": "a", "fallback_model": ""}) == ["a"]
        assert gemini_models({"model": "a", "fallback_model": "a"}) == ["a"]
        assert gemini_models({"model": "a", "fallback_model": "b"}) == ["a", "b"]
        assert gemini_models({"model": "a", "fallback_model": "b"}, "c") == ["c", "a", "b"]   # 使用者選的先試，備援照舊
        assert gemini_models({"model": "a", "fallback_model": "b"}, "b") == ["b", "a"]


if __name__ == "__main__":
    unittest.main()
