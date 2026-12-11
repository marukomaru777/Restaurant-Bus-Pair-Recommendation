"""選餐 agent 的護欄與流程（用寫好劇本的假模型）。不呼叫 Gemini 與 TDX。"""
from datetime import datetime
import argparse
import json
import unittest

import paths  # noqa: F401  先設好模組路徑
from paths import CORE
from settings import setting  # noqa: E402
import proto  # noqa: E402
from agent import (GuardrailError, Session, TOOLS, contents, declarations, evidence, rule_llm)


class AgentTest(unittest.TestCase):
    def test_agent(self):
        restaurants = json.loads((CORE / "restaurants_sample.json").read_text(encoding="utf-8"))["restaurants"]
        query = {"context": "慶生", "budget": 600, "dine_at": "2026-11-20T19:00", "origin": "24.1372,120.6869",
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
        # 使用者偏好（喜歡吃／避開）一起給 agent：召回結果標出每家碰到哪些偏好（店名、支持評論、反證），
        # 讓模型挑查核對象時參考；判定與排序仍由程式決定，結果不因偏好改變
        names = {r["id"]: r["name"] for r in restaurants}
        liked = next(i for i, n in names.items() if "A" in n)
        s = Session({**query, "likes": [names[liked][:2], "不存在的字"], "avoids": []}, restaurants, proto.plans_offline)
        cands = {c["id"]: c for c in s.retrieve_candidates()["candidates"]}
        assert cands[liked]["prefs"] == {"likes": [names[liked][:2]], "avoids": []}, cands[liked]
        assert all("prefs" not in c for c in Session(query, restaurants, proto.plans_offline).retrieve_candidates()["candidates"])
        out = s.run(scripted({"tool": "retrieve_candidates", "args": {}},
                             {"tool": "check_restaurants", "args": {"ids": ["R1", "R3", "R4"]}},
                             {"tool": "finish", "args": {}}))
        assert [x["r"]["id"] for x in out["recommended"]] == ["R1"], out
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
        # 每輪最多查 per_round 家；查交通前先查店家資料（HERE），補上影片缺的營業時間，結果記在這一輪
        s = Session(query, restaurants, proto.plans_offline)
        s.retrieve_candidates()
        try:
            s.check_restaurants(["R1"] * (setting("agent", "per_round") + 1))
            raise AssertionError("一輪超過 per_round 家應該被擋")
        except GuardrailError as e:
            assert "一輪最多" in str(e)
        seen = []
        def look(shop, dine_at):
            seen.append((shop["id"], dine_at.isoformat()))
            return ({**shop, "hours": [["00:00", "23:59"]]}, ["營業時間"]) if shop["id"] == "R3" else (shop, [])
        s = Session(query, restaurants, proto.plans_offline, lookup=look)
        s.retrieve_candidates()
        out = s.check_restaurants(["R1", "R3"])
        assert seen == [("R1", "2026-11-20T19:00:00"), ("R3", "2026-11-20T19:00:00")]
        assert out["lookup"] == [{"id": "R3", "filled": ["營業時間"]}]
        assert s.checked["R3"]["r"]["hours"] == [["00:00", "23:59"]]          # 查核用的是補過的資料
        # 有好幾家分店的店：用離出發地最近的那家查營業時間與交通
        far = {"lat": 24.30, "lng": 120.80, "address": "遠的分店"}
        near = {"lat": 24.1373, "lng": 120.6870, "address": "近的分店"}
        chain = [{**r, **far, "branches": [far, near]} if r["id"] == "R1" else r for r in restaurants]
        seen = []
        s = Session(query, chain, proto.plans_offline, lookup=lambda shop, dine_at: seen.append(shop) or (shop, []))
        s.retrieve_candidates()
        s.check_restaurants(["R1", "R3"])
        assert seen[0]["address"] == "近的分店" and (seen[0]["lat"], seen[0]["lng"]) == (24.1373, 120.6870)
        assert s.checked["R1"]["r"]["address"] == "近的分店" and seen[1]["id"] == "R3"
        # selection="llm"：程式只排除明確不行的店（停業、超出預算、來不及吃、沒座標），其餘連同評論交給模型挑
        place = lambda i, lat=24.1462, **kw: {"id": i, "name": i, "lat": lat, "lng": 120.6869, "price": [1, 200], "closed_weekdays": [],
                                              "hours": [["11:00", "22:00"]], "reviews": [f"【料理風味】{i}的湯很好喝"], "counter": [f"{i}要排隊"], **kw}
        shops = [place("遠", 24.1672), place("近"), place("貴", price=[500, 900]), place("沒開", hours=[["06:00", "10:00"]]),
                 place("沒座標", None), place("價格不明", price=None), place("停業", closed="暫停營業")]
        s = Session({**query, "context": "晚餐", "budget": 200}, shops, proto.plans_offline, selection="llm")
        out = s.retrieve_candidates()
        assert [c["id"] for c in out["candidates"]] == ["近", "價格不明", "遠"], out                  # 由近到遠
        assert out["candidates"][0]["reviews"] == ["【料理風味】近的湯很好喝"] and [c["price_fit"] for c in out["candidates"]] == ["接近", "不明", "接近"] and out["candidates"][0]["counter"] == ["近要排隊"]
        assert out["candidates"][0]["price"] == [1, 200] and 900 < out["candidates"][0]["distance_m"] < 1100
        assert out["notes"] == ["程式先排除 4 家：停業 1、超出預算 1、來不及用餐 1、沒有座標 1"], out["notes"]
        # 價格要接近預算：只說場合時，「偏低」的直接不給模型挑；指定料理時留著（有賣的可能只有便宜的店）；剩不到一輪的量就不排除
        many = [place(f"店{i}", price=[400, 600]) for i in range(5)] + [place("便宜", price=[1, 200])]
        listed = lambda context, shops: Session({**query, "context": context, "budget": 1000}, shops, proto.plans_offline, selection="llm").retrieve_candidates()
        names = lambda out: {c["id"] for c in out["candidates"]}
        got = listed("約會、慶生", many)
        assert "便宜" not in names(got) and got["notes"] == ["程式先排除 1 家：比預算低很多 1"]
        assert "便宜" in names(listed("牛肉麵", many)) and "便宜" in names(listed("約會", many[1:]))
        # 預算只當上限（首頁「幫我找一間」）：便宜的留著、也不標「偏低」，超過的照樣排除
        cap = Session({**query, "context": "晚餐", "budget": 1000, "cap_only": True}, [*many, place("很貴", price=[5000, 9000])], proto.plans_offline, selection="llm")
        got = cap.retrieve_candidates()
        assert names(got) == {c["id"] for c in many} and {c["price_fit"] for c in got["candidates"]} == {"不限"}, got
        # 不限預算：貴的、便宜的都列
        free = Session({**query, "context": "約會", "budget": None}, [*many, place("很貴", price=[5000, 9000])], proto.plans_offline, selection="llm")
        assert names(free.retrieve_candidates()) == {*(c["id"] for c in many), "很貴"}
        # 知識圖譜：標出坐一班公車就到的店給模型參考；沒接圖譜就不標，挑店不受影響
        assert all("direct_bus" not in c for c in out["candidates"])
        asked = []
        linked = Session({**query, "context": "晚餐", "budget": 200}, shops, proto.plans_offline, selection="llm",
                         direct=lambda origin: asked.append(origin) or ("Neo4j", {"近": ["89", "23"]}))
        got = linked.retrieve_candidates()
        assert {c["id"]: c["direct_bus"] for c in got["candidates"]} == {"近": ["89", "23"], "價格不明": [], "遠": []}
        assert asked == [(24.1372, 120.6869)] and got["notes"][-1] == "知識圖譜（Neo4j）：1 家坐一班公車就到"
        # 模型挑店時附符合程度與引文：程度換成情境分數；引文要逐字在評論裡才採用
        s.check_restaurants(picks=[{"id": "近", "fit": "高", "quote": "湯很好喝", "style": "保守"}, {"id": "遠", "fit": "低", "quote": "模型編的", "style": "大膽"}])
        assert s.checked["近"]["rel"] == 0.8 and s.checked["近"]["quote"] == "【料理風味】近的湯很好喝"
        assert s.checked["遠"]["rel"] == 0.2 and s.checked["遠"]["quote"] is None
        assert s.checked["近"]["style"] == "保守" and s.checked["遠"]["style"] == "大膽"
        # 驗證 agent：AI 判斷情境（T／F／U），成為多出來的一項查核；F 列暫定，T 要有對得上的引文
        calls, asked_bus = [], []

        def judge(context, picked):
            calls.append((context, [p["id"] for p in picked]))
            return [{"id": "近", "state": "T", "reason": "評論說湯好喝", "quote": "湯很好喝"},
                    {"id": "遠", "state": "F", "reason": "不是晚餐", "quote": ""},
                    {"id": "價格不明", "state": "T", "reason": "編的", "quote": "評論裡沒有這句"}]

        def plans(origin, r, *a, **kw):
            asked_bus.append(r["id"])
            return proto.plans_offline(origin, r, *a, **kw)
        checked_by_ai = Session({**query, "context": "晚餐", "budget": 200}, [*shops, place("漏掉", price=[100, 150])], plans, selection="llm", verify=judge)
        checked_by_ai.retrieve_candidates()
        out = checked_by_ai.check_restaurants(picks=[{"id": i, "fit": "高", "quote": "", "style": st} for i, st in
                                                     (("近", "保守"), ("遠", "保守"), ("價格不明", "大膽"), ("漏掉", "大膽"))])
        assert [(c, sorted(ids)) for c, ids in calls] == [("晚餐", sorted(["近", "遠", "價格不明", "漏掉"]))]
        said = {x["id"]: (x["state"], x["checks"]["情境"]) for x in out["results"]}
        assert said["近"] == ("T", "T 評論說湯好喝「湯很好喝」"), said
        assert said["遠"] == ("U", "F 不是晚餐") and "遠" in asked_bus              # 情境是 AI 判的：不符合也不直接淘汰，列暫定
        assert said["價格不明"][1].startswith("U ") and said["價格不明"][0] == "U"   # 引文對不上：不能當成通過
        assert said["漏掉"][0] == "T" and said["漏掉"][1].startswith("U ") and "沒有判斷" in said["漏掉"][1]   # D033：只有情境查不到，加權分數還在門檻以上
        ranked = checked_by_ai.results()["recommended"]
        assert [x["r"]["id"] for x in ranked] == ["近", "漏掉"], [x["score"] for x in ranked]   # 有評論佐證的排前面
        # 已經有店通過就不能再問替代方案：推薦會被問題蓋掉
        try:
            checked_by_ai.ask_user("要提高預算嗎？", proposal={"field": "budget", "value": 300})
            raise AssertionError("有店通過時應該直接 finish")
        except GuardrailError as e:
            assert "finish" in str(e)
        # 半夜：沒有一家確定有開時說明原因，也不逼模型一輪一輪再挑（都查不到營業時間，不可能通過）
        late = Session({**query, "context": "宵夜", "budget": 200, "dine_at": "2026-11-20T04:00"}, [*shops, *[place(f"不明{i}", hours=None, geo_source="here") for i in range(6)]], proto.plans_offline, selection="llm", verify=lambda *a: [])
        why = "04:00 沒有查得到營業中的店，剩下 6 家查不到營業時間，最多只能列為暫定"
        assert why in late.retrieve_candidates()["notes"] and late.why_none == why
        late.check_restaurants(picks=[{"id": "不明0", "fit": "高", "quote": "", "style": "保守"}])
        assert late.finish()["recommended"] == []
        # AI 說 T 也推翻不了程式的判定：超出步行上限照樣不通過
        strict = Session({**query, "context": "晚餐", "budget": 200, "walk": 1}, shops, proto.plans_offline, selection="llm", verify=judge)
        strict.retrieve_candidates()
        got = strict.check_restaurants(picks=[{"id": "近", "fit": "高", "quote": "", "style": "保守"}])["results"][0]
        assert got["checks"]["情境"].startswith("T") and got["state"] == "F", got
        assert all("情境" not in x["checks"] for x in s.checked.values())            # 沒給驗證 agent（對照組、離線）就沒有這項
        ok_pick = {"id": "價格不明", "fit": "高", "quote": "", "style": "保守"}
        for bad in ([{**ok_pick, "id": "停業"}], [{**ok_pick, "fit": "超高"}], [{"fit": "高"}], [], [{**ok_pick, "style": "普通"}]):
            try:
                s.check_restaurants(picks=bad)
                raise AssertionError(f"應該被擋：{bad}")
            except GuardrailError:
                pass
        # 一輪 5 家＝最多 3 家保守、2 家大膽，超過就擋
        many = [place(f"店{i}") for i in range(8)]
        pick = lambda safe, bold: [{"id": f"店{i}", "fit": "中", "quote": "", "style": "保守" if i < safe else "大膽"} for i in range(safe + bold)]
        for safe, bold in ((4, 1), (2, 3), (5, 0)):
            s = Session({**query, "budget": 200}, many, proto.plans_offline, selection="llm")
            s.retrieve_candidates()
            try:
                s.check_restaurants(picks=pick(safe, bold))
                raise AssertionError(f"保守 {safe} 大膽 {bold} 應該被擋")
            except GuardrailError as e:
                assert "3 家保守" in str(e) and "2 家大膽" in str(e)
        assert len(s.check_restaurants(picks=pick(3, 2))["results"]) == 5
        # 模型看完全部店家覺得都不符合，可以直接結束；用檢索召回時照舊要先查核
        s = Session(query, restaurants, proto.plans_offline, selection="llm")
        s.retrieve_candidates()
        assert s.finish() == {"recommended": [], "uncertain": [], "rejected": []}
        # 停業的店（語料步驟 11 標 closed）不進候選；用檢索召回時說明排除了誰
        shut = [{**r, "closed": "暫停營業"} if r["id"] == "R1" else r for r in restaurants]
        for selection in ("retrieval", "llm"):
            s = Session(query, shut, proto.plans_offline, selection=selection)
            out = s.retrieve_candidates()
            assert out["candidates"] and "R1" not in [c["id"] for c in out["candidates"]] and "R1" not in s.candidates
        s = Session(query, shut, proto.plans_offline)
        assert s.retrieve_candidates()["notes"] == ["已排除停業的店：示意餐廳 A（勤美）（暫停營業）"]
        ok, maybe, no, _ = proto.recommend(argparse.Namespace(**query, k=5), shut, proto.plans_offline)
        assert ok + maybe + no and "R1" not in [x["r"]["id"] for x in ok + maybe + no]
        # 即時查詢（給了 now）時，不能提議已經過去的訂位時間（TDX 不收，使用者也去不了）
        from datetime import datetime
        s = Session(query, restaurants, proto.plans_offline, now=datetime(2026, 11, 20, 0, 50))
        try:
            s.ask_user("改傍晚？", proposal={"field": "dine_at", "value": "2026-11-19T18:00"})
            raise AssertionError("過去的訂位時間應該被擋")
        except GuardrailError as e:
            assert "已經過了" in str(e)
        s.ask_user("改明天傍晚？", proposal={"field": "dine_at", "value": "2026-11-20T18:00"})
        assert s.pending["proposal"]["value"] == "2026-11-20T18:00"
        # 取證據直接讀 restaurants.json：【面向｜標籤】拆開，reviews 是正面、counter 是反面、neutral 是中立；只有一支來源影片時附上來源
        shop = {"id": "R9", "name": "示意餐廳", "reviews": ["【用餐氛圍｜慶生、朋友】包廂很適合慶生", "沒有標籤的評論"],
                "counter": ["【料理風味】口味偏鹹"], "neutral": ["【服務品質】要先訂位"], "sources": [{"video": "https://youtu.be/x", "published_at": "2025-05-28"}]}
        ev = evidence(shop)
        assert ev[0] == {"text": "包廂很適合慶生", "stance": "正面", "aspect": "用餐氛圍", "tags": ["慶生", "朋友"],
                         "sources": ["https://youtu.be/x"]}, ev
        assert ev[1]["aspect"] is None and ev[1]["tags"] == [] and [x["stance"] for x in ev[2:]] == ["反面", "中立"]
        assert evidence({**shop, "sources": [{"video": "a"}, {"video": "b"}]})[0]["sources"] == []
        s = Session(query, restaurants, proto.plans_offline)
        s.retrieve_candidates()
        ev = s.get_evidence("R1")["evidence"]
        assert ev[0]["text"] == "包廂很適合慶生，店家會幫忙準備蛋糕" and ev[0]["stance"] == "正面"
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
                       {"tool": "ask_user", "args": {"question": "改 19:15？", "options": ["好", "不要"],
                                                     "proposal": {"field": "dine_at", "value": "2026-11-20T19:15"}}})
        out = s.run(llm)
        assert out["status"] == "asking" and out["question"] == "改 19:15？" and out["options"] == ["同意", "不要"]
        s.answer("不要", accept=False)
        assert s.query["dine_at"] == "2026-11-20T19:00" and s.candidates is not None
        s.pending = {"question": "q", "options": [], "proposal": {"field": "dine_at", "value": "2026-11-20T19:15"}}
        s.answer("好", accept=True)
        assert s.query["dine_at"] == "2026-11-20T19:15" and s.candidates is None and s.checked == {}
        assert [t["tool"] for t in s.trace[-2:]] == ["user_answer", "user_answer"] and s.trace[-1]["result"]["applied"]
        # 不能提議改不存在或不允許的欄位（例如偷改出發地以外的內部設定）
        s.pending = None
        out = s.run(scripted({"tool": "ask_user", "args": {"question": "q", "proposal": {"field": "k", "value": 99}}},
                             {"tool": "ask_user", "args": {"question": "從哪裡出發？"}}))
        assert "error" in s.trace[-2] and out["status"] == "asking" and out["proposal"] is None
        # 提議的值要合法：步行要整數、訂位時間要是日期時刻、預算要正整數；不合法 → 護欄錯誤
        for bad in ({"field": "walk", "value": "多一點"}, {"field": "dine_at", "value": "晚一點"}, {"field": "budget", "value": -5}):
            try:
                s.ask_user("q", proposal=bad)
                raise AssertionError(bad)
            except GuardrailError:
                pass
        s.ask_user("q", proposal={"field": "walk", "value": "15"})
        assert s.pending["proposal"]["value"] == 15 and s.pending["options"] == ["同意", "不要"]   # 有提議時按鈕固定為同意／不要
        # Gemini 對話內容由 trace 重建：每步 = 模型的工具呼叫 + 工具結果（或護欄錯誤）；使用者回答是 user 文字
        trace = [{"tool": "retrieve_candidates", "args": {}, "result": {"candidates": []}},
                 {"tool": "finish", "args": {}, "error": "還沒有查核"},
                 {"tool": "user_answer", "args": {"text": "好", "accept": True}, "result": {"applied": True}}]
        cs = contents(query, trace)
        assert [c.role for c in cs] == ["user", "model", "user", "model", "user", "user"]
        assert cs[1].parts[0].function_call.name == "retrieve_candidates"
        assert cs[4].parts[0].function_response.response == {"error": "還沒有查核"}
        assert "同意" in cs[5].parts[0].text
        assert {d.name for d in declarations()} == set(TOOLS)
        # 查核輪數（最多 max_rounds 輪）：每輪從候選清單挑還沒查過的店交給程式查核；
        # 一輪都沒通過才換下一批，超過輪數就只能 ask_user 提替代方案或 finish
        s = Session({**query, "budget": 1}, restaurants, proto.plans_offline)   # 預算 1 元：每家都不通過
        s.retrieve_candidates()
        try:
            s.check_restaurants(["R4"])
            s.check_restaurants(["R4"])
            raise AssertionError("同一家不該重查")
        except GuardrailError as e:
            assert "已經查過" in str(e)
        s.check_restaurants(["R3"])
        s.rounds = setting("agent", "max_rounds") - 1
        assert s.check_restaurants(["R1"])["round"] == setting("agent", "max_rounds")
        try:
            s.check_restaurants(["R1"])
            raise AssertionError("超過輪數應該被擋")
        except GuardrailError as e:
            assert f"{setting('agent', 'max_rounds')} 輪" in str(e)
        s.pending = {"question": "q", "options": [], "proposal": {"field": "budget", "value": 600}}
        s.answer("同意", accept=True)                      # 使用者同意改需求 → 重新召回，輪數重算
        s.retrieve_candidates()
        assert s.check_restaurants(["R1"])["round"] == 1
        # 至少 1 家推薦、推薦＋暫定滿 max_results 家才能停（D035）：留下查過的，再從沒挑過的店挑；每輪擋一次，模型確認沒有合適的才放行
        more = [{**restaurants[0], "id": f"M{i}", "lat": 24.1462, "lng": 120.6869, "price": [100, 150], "hours": None, "closed": None} for i in range(7)]
        pick = lambda *ids: [{"id": f"M{i}", "fit": "高", "quote": "", "style": "保守"} for i in ids]
        s = Session({**query, "context": "晚餐", "budget": 200}, more, proto.plans_offline, selection="llm")
        s.retrieve_candidates()
        s.check_restaurants(picks=pick(0, 1))
        for i, x in enumerate(s.checked.values()):
            x["state"], x["score"] = "TU"[i], 0.5
        for early in (s.finish, lambda: s.ask_user("要提高預算嗎？")):
            s.urged = 0
            try:
                early()
                raise AssertionError("店不夠，應該要再挑")
            except GuardrailError as e:
                assert "推薦 1 家、暫定 1 家" in str(e) and "5 家沒挑過" in str(e), e
        assert [x["r"]["id"] for x in s.finish()["recommended"]] == ["M0"]    # 同一輪再說一次要結束：放行，通過的留著
        s.check_restaurants(picks=pick(2))
        assert "M0" in s.checked                                             # 通過的保留
        for x in s.checked.values():
            x["state"], x["score"] = "T", 0.5
        s.checked.update({f"補{i}": {"state": "T", "score": 0.4, "r": {"id": f"補{i}"}} for i in range(2)})
        assert len(s.finish()["recommended"]) == 5                           # 滿了就結束
        states = lambda text: {f"K{i}": {"state": st, "score": 0.5 if st == "T" else None, "rel": 0.5, "r": {"id": f"K{i}"},
                                         "checks": {"預算": ("T", ""), "交通": (st, ""), "營業": ("T" if i % 2 else st, "")}} for i, st in enumerate(text)}
        s.checked, s.urged = states("TUUUU"), 0
        out = s.finish()                                                     # 1 家推薦＋4 家暫定：夠了，不用再挑
        assert [len(out[k]) for k in ("recommended", "uncertain")] == [1, 4], out
        s.checked, s.urged = states("UUUUU"), 0
        with self.assertRaises(GuardrailError):                              # 一家推薦都沒有：再挑
            s.finish()
        s.checked, s.urged = states("TTUUUUUF"), 0
        out = s.finish()                                                     # 推薦＋暫定最多 5 家；暫定留查到最多的
        assert [len(out[k]) for k in ("recommended", "uncertain", "rejected")] == [2, 3, 1], out
        assert [x["r"]["id"] for x in out["uncertain"]] == ["K3", "K5", "K2"], out
        s.checked, s.rounds, s.urged = {"M0": {"state": "F", "r": {"id": "M0"}}}, setting("agent", "max_rounds"), 0
        s.finish()                                                           # 輪數用完就停，不會無限找
        # 規則版規劃器（沒有 Gemini 或離線 demo 時用；也是做法 A 的對照）：召回 → 每輪查 k 家，沒通過就查下一批 → 結束
        s = Session(query, restaurants, proto.plans_offline)
        out = s.run(rule_llm(k=2))
        assert [t["tool"] for t in out["trace"]] == ["retrieve_candidates", "check_restaurants", "check_restaurants", "finish"]
        assert [t["args"]["ids"] for t in out["trace"][1:3]] == [["R4", "R3"], ["R1"]]
        assert [x["r"]["id"] for x in out["recommended"]] == ["R1"]
        # 召回不到任何店時可以直接結束（沒有東西可查），不會卡到步數上限
        out = Session({**query, "context": "火星料理"}, restaurants, proto.plans_offline).run(rule_llm())
        assert out["status"] == "done" and not out["recommended"] and len(out["trace"]) == 2
        # 步數上限：模型一直不結束 → 停下來，仍回傳目前已查證的結果
        s = Session(query, restaurants, proto.plans_offline)
        out = s.run(lambda history: {"tool": "retrieve_candidates", "args": {}})
        assert out["status"] == "step_limit" and len(out["trace"]) == setting("agent", "max_steps")


if __name__ == "__main__":
    unittest.main()
