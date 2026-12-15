"""API：起一個臨時伺服器，用離線模式打一次。不呼叫 Gemini 與 TDX。"""
from datetime import datetime
from datetime import timedelta
from pathlib import Path
from unittest import mock
import json
import os
import re
import threading
import time
import unittest
import urllib.error
import urllib.parse
import urllib.request

import paths  # noqa: F401  先設好模組路徑
from paths import CORE
import settings  # noqa: E402
from settings import setting  # noqa: E402
import agent  # noqa: E402
import parse as parser  # noqa: E402
import proto  # noqa: E402
import recordings  # noqa: E402
import server as api  # noqa: E402
import uvicorn  # noqa: E402
from server import HINTS, bus_options, item_json

TESTS = Path(__file__).parent


class ServerTest(unittest.TestCase):
    def test_server(self):
        # 測試會換掉的東西，結束後還原
        for module, names in ((api, ["data_path"]), (parser, ["parse"]), (proto, ["tdx_get", "recommend"]), (agent, ["gemini_llm"]), (recordings, ["mode", "FILE"])):
            for attr in names:
                self.addCleanup(setattr, module, attr, getattr(module, attr))
        environ = mock.patch.dict(os.environ)
        environ.start()
        self.addCleanup(environ.stop)
        api.data_path = lambda: CORE / "restaurants_sample.json"  # 固定用示意資料，結果才可預期
        no_db = mock.patch.object(api.graph, "around", lambda origin: None)   # 測試不連 Neo4j
        no_db.start()
        self.addCleanup(no_db.stop)
        recordings.mode = lambda: "real"   # 不受 .env 的 MOCK 影響
        os.environ["RETRIEVAL_METHOD"] = "bm25"   # 召回固定用 bm25：不呼叫 Gemini，結果才可預期
        server = uvicorn.Server(uvicorn.Config(api.app, host="127.0.0.1", port=8765, log_level="warning"))
        threading.Thread(target=server.run, daemon=True).start()
        while not server.started:
            time.sleep(0.05)
        base = "http://127.0.0.1:8765"

        def post(body):
            req = urllib.request.Request(base + "/recommend", json.dumps(body).encode(), {"Content-Type": "application/json"})
            try:
                with urllib.request.urlopen(req) as r:
                    return r.status, json.load(r)
            except urllib.error.HTTPError as e:
                return e.code, json.load(e)

        good = {"context": "慶生", "budget": 600, "dine_at": "2026-11-20T19:00", "origin": [24.1372, 120.6869], "offline": True}
        status, res = post(good)
        assert status == 200, res
        assert res["recommended"] and res["uncertain"], res   # 示意資料：A 推薦；C 缺價格、D 跨預算 → 不確定
        for x in res["recommended"]:
            assert x["checks"]["budget"]["state"] == "T" and x["evidence"]
            assert x["checks"]["boarding"]["state"] == "T" and x["checks"]["transfer"]["state"] == "T"   # 式 4.1、4.2
            assert x["checks"].get("context") is None   # 驗證 agent 只在 AI 挑店時用
            assert x["boarding_basis"] == "timetable"   # 離線不查即時到站
            assert -1 <= x["score"] <= 1   # 式 4.4：加分項減扣分項，權重和為 1，可能為負
            assert x["explanation_source"] == "template" and x["explanation"].startswith(x["name"])   # offline → 模板
            assert "from" in x["route"]["sections"][1] and x["route"]["sections"][1]["bus"]   # 欄位名是 from，不是 from_
        assert res["request"]["origin"] == [24.1372, 120.6869] and res["request"]["meal_min"] == 90
        assert "假設 90 分鐘" in " ".join(res["notes"])
        status, free = post({**good, "budget": None})   # 不限預算：缺價格、跨預算的店不再因為價格變成不確定
        assert status == 200 and all(x["checks"]["budget"] == {"state": "T", "reason": "不限預算"} for g in ("recommended", "uncertain") for x in free[g]), free
        assert post({k: v for k, v in good.items() if k != "budget"}) == (400, {"error": HINTS["budget"]})   # 沒給和不限是兩回事
        assert post({**good, "budget": "600"}) == (400, {"error": HINTS["budget"]})
        assert post({**good, "origin": [120.68, 24.13]}) == (400, {"error": HINTS["origin"]})   # 經緯度寫反
        assert "晚於現在" in post({**good, "offline": False, "dine_at": "2020-01-01T10:00"})[1]["error"]
        assert "沒有提到" in post({**good, "context": "火星料理"})[1]["notes"][-1]
        # /parse：不打 Gemini，換成假的解析結果，只測路由、驗證與回傳格式
        fake = parser.Parsed(context="慶生", context_quote="慶生", budget_amount=600, budget_scope="每人", budget_quote="600")
        parser.parse = lambda text: parser.finish(fake, text, datetime(2026, 11, 19, 15, 0))
        os.environ.setdefault("GEMINI_API_KEY", "test")
        def post_parse(body):
            req = urllib.request.Request(base + "/parse", json.dumps(body).encode(), {"Content-Type": "application/json"})
            try:
                with urllib.request.urlopen(req) as r:
                    return r.status, json.load(r)
            except urllib.error.HTTPError as e:
                return e.code, json.load(e)
        status, pres = post_parse({"text": "慶生 每人600"})
        assert status == 200 and pres["request"] == {"context": "慶生", "budget": 600}, pres
        assert not pres["ready"] and pres["questions"][0]["field"] == "dine_at"
        assert post_parse({"text": ""}) == (400, {"error": HINTS["text"]})
        # /agent：規則版規劃器，一次跑完
        def post_to(path, body):
            req = urllib.request.Request(base + path, json.dumps(body).encode(), {"Content-Type": "application/json"})
            try:
                with urllib.request.urlopen(req) as r:
                    return r.status, json.load(r)
            except urllib.error.HTTPError as e:
                return e.code, json.load(e)
        status, ag = post_to("/agent", {**good, "planner": "rule"})
        assert status == 200 and ag["status"] == "done" and ag["session_id"], ag
        assert [x["id"] for x in ag["recommended"]] == [x["id"] for x in res["recommended"]]
        assert [t["tool"] for t in ag["trace"]] == ["retrieve_candidates", "check_restaurants", "finish"]
        assert "_model" not in ag["trace"][0] and ag["trace"][-1]["result"] is None   # 不外洩模型原始回應、不重複結果
        # 使用者偏好（喜歡吃／避開）一起送給 agent：進到需求裡、召回結果標出碰到的偏好；不影響程式判定與排序
        status, ag = post_to("/agent", {**good, "planner": "rule", "likes": ["示意"], "avoids": ["辣"]})
        assert status == 200 and ag["query"]["likes"] == ["示意"] and ag["query"]["avoids"] == ["辣"], ag
        assert all(c["prefs"]["likes"] == ["示意"] for c in ag["trace"][0]["result"]["candidates"]), ag["trace"][0]
        assert [x["id"] for x in ag["recommended"]] == [x["id"] for x in res["recommended"]]
        status, bad = post_to("/agent", {**good, "likes": ["x" * 21]})
        assert status == 400, bad
        # 評論有整理過的就一起回，沒有是 null；原文照樣回
        assert "evidence_summary" in res["recommended"][0] and res["recommended"][0]["evidence_summary"] is None
        review = "【料理風味】好吃"
        x = {"r": {"id": "R1", "name": "甲", "reviews": [review], "reviews_tidy": ["整理過"], "counter": [review, "沒整理", "看不懂"], "counter_tidy": ["整理過", None, ""]}, "checks": {}, "state": "T", "rel": 1, "quote": review}
        assert item_json({**x, "r": {**x["r"], "neutral": ["要訂位"], "neutral_tidy": ["要先訂位"]}})["neutral_evidence"] == ["要訂位"]
        assert item_json(x)["neutral_summaries"] == [] and item_json(x)["evidence_summary"] == "整理過" and item_json(x)["counter_summaries"] == ["整理過", None, None]
        # /recheck：儲存的推薦當天重查一家店的交通；不呼叫 Gemini
        status, re1 = post_to("/recheck", {**good, "id": res["recommended"][0]["id"], "relevance": 0.8})
        assert status == 200 and "realtime" not in re1, re1
        assert post_to("/recheck", {**good, "offline": False, "id": "nope", "dine_at": "2020-01-01T10:00", "leave_at": "2099-01-01T10:00"})[0] == 404   # 訂位時間過了也能查現在出發
        # cap_only：預算只當上限，便宜的店排序不扣分
        status, cap = post_to("/agent", {**good, "budget": 5000, "planner": "rule", "cap_only": True})
        near = post_to("/agent", {**good, "budget": 5000, "planner": "rule"})[1]
        assert status == 200 and cap["query"]["cap_only"] is True and "cap_only" not in near["query"], cap
        assert cap["recommended"][0]["score"] > near["recommended"][0]["score"], (cap, near)
        # leave_at：現在就出發，查這個時間開的車；沒有訂位時間可比，抵達時間不算遲到
        status, go = post_to("/agent", {**good, "planner": "rule", "leave_at": "2026-11-20T18:00"})
        assert status == 200 and go["query"]["leave_at"] == "2026-11-20T18:00", go
        r1 = next(x for g in ("recommended", "uncertain", "rejected") for x in go[g] if x["route"])
        assert r1["route"]["depart"].startswith("2026-11-20T18:00") and r1["checks"]["transit"]["state"] == "T", r1
        status, re2 = post_to("/recheck", {**good, "id": res["recommended"][0]["id"], "dine_at": "2026-11-20T18:00", "leave_at": "2026-11-20T18:00"})
        assert re2["options"][0]["depart"].startswith("2026-11-20T18:00") and re2["item"]["checks"]["transit"]["state"] == "T", re2
        status, shut = post_to("/recheck", {**good, "id": res["recommended"][0]["id"], "dine_at": "2026-11-20T03:00", "leave_at": "2026-11-20T03:00"})
        assert shut["item"]["checks"]["hours"]["state"] == "F" and shut["options"], shut["item"]["checks"]   # 現在沒開也要列公車
        o1 = re1["options"][0]
        ride = lambda bus, end: {"end_time": f"2026-11-20T{end}:00", "sections": [{"type": "transit", "transport": {"name": bus}, "departure": {"place": {}}}]}
        two, seven = [ride("1", "19:05"), ride("2", "19:06")], datetime(2026, 11, 20, 19, 0)
        assert bus_options(two, seven) == two[:1] and bus_options(two) == two      # 晚到超過 5 分的不列
        assert datetime.fromisoformat(o1["depart"]) - datetime.fromisoformat(o1["leave_by"]) == timedelta(minutes=setting("defaults", "boarding_buffer_min"))
        assert re1["options"] and re1["options"][0]["sections"][1]["bus"], re1      # 到得了的搭法
        assert re1["item"]["route"] and re1["item"]["checks"]["transit"]["state"] == "T" and re1["item"]["relevance"] == 0.8
        # to：目的地不是推薦的店，使用者自己搜尋的地點；不看店家資料
        status, spot = post_to("/recheck", {**good, "id": "place", "to_name": "自選地點", "to": [24.15, 120.66], "leave_at": "2026-11-20T18:00"})
        assert status == 200 and spot["item"]["name"] == "自選地點" and "options" in spot, spot
        # /direct：知識圖譜裡從這裡一班車就到的路線，不呼叫 TDX
        with urllib.request.urlopen(base + "/direct?lat=24.1793&lng=120.6235&to_lat=24.1559&to_lng=120.6565&walk=10") as r:
            rides = json.loads(r.read())["rides"]
        assert any(x["bus"] == "302" for x in rides) and all(x["walk"] <= 10 and x["walk_in"] <= 10 for x in rides), rides
        # /stations：用站名找站牌，不呼叫 TDX
        with urllib.request.urlopen(base + "/stations?q=" + urllib.parse.quote("福安(專用道)")) as r:
            poles = json.loads(r.read())["stations"]
        assert poles[0]["name"] == "福安(專用道)" and "300" in poles[0]["buses"] and 24 < poles[0]["lat"] < 25, poles
        # /shops：用店名找目的地
        name = res["recommended"][0]["name"]
        with urllib.request.urlopen(base + "/shops?q=" + urllib.parse.quote(name[:3])) as r:
            status, hits = r.status, json.loads(r.read())
        assert status == 200 and any(h["name"] == name and h["lat"] for h in hits["shops"]), hits
        assert post_to("/recheck", {**good, "id": "nope"}) == (404, {"error": "這家店目前沒有資料或已停業"})
        assert post_to("/recheck", good) == (400, {"error": HINTS["id"]})
        # /live：每條公車的即時到站（換成假的 TDX）；一次問完所有路線
        real_recommend = proto.recommend
        asked = []
        eta = {"RouteName": {"Zh_tw": "89"}, "StopName": {"Zh_tw": "車站"}, "Direction": 0, "StopSequence": 1, "StopStatus": 1,
               "NextBusTime": "2026-12-10T18:30:00+08:00", "SrcUpdateTime": "2026-12-10T18:00:00+08:00"}
        proto.tdx_get = lambda path, **q: asked.append((path, q)) or (200, json.dumps([eta]))
        buses = [{"bus": "89", "from": "車站", "to": "郵局"}, {"bus": "O'1", "from": "車站", "to": "郵局"}]
        status, lv = post_to("/live", {"buses": buses})
        assert status == 200 and lv["buses"][0] == {**buses[0], "plate": None, "minutes": None, "ride_minutes": None, "line": None, "arrivals": [], "time": "18:30", "status": None}, lv
        assert lv["buses"][1]["status"] == "沒有即時資料" and len(lv["updated"]) == 5
        assert len(asked) == 1 and asked[0][1]["$filter"] == "StopName/Zh_tw eq '車站' or StopName/Zh_tw eq '郵局'", asked   # 還沒上車：只抓上下車那兩站
        post_to("/live", {"buses": [{**buses[1], "plate": "AAA-1"}]})   # 已經上車：抓整條路線
        assert asked[1][1]["$filter"] == "RouteName/Zh_tw eq 'O''1'", asked
        # 路網只留市區公車：直達、同一段路的其他公車都不會出現公路客運
        net = api.bus_network()["routes"]
        assert all(proto.city_bus(r["name"]) for r in net) and len(net) > 500
        # /near_bus：輸入搭的公車號碼，回離使用者最近的幾台車（TDX 公車 GPS）
        now_gps = datetime.now().strftime("%Y-%m-%dT%H:%M:%S+08:00")
        cars = [{"PlateNumb": p, "Direction": 0, "DutyStatus": 0, "GPSTime": now_gps, "BusPosition": {"PositionLat": lat, "PositionLon": 120.68}} for p, lat in (("B", 24.20), ("A", 24.1481))]
        proto.tdx_get = lambda path, **q: asked.append((path, q)) or (200, json.dumps(cars))
        with urllib.request.urlopen(base + "/near_bus?" + urllib.parse.urlencode({"bus": "綠1", "lat": 24.148, "lng": 120.68})) as r:
            near = json.loads(r.read())
        assert asked[-1][0].endswith("/RealTimeByFrequency/City/Taichung/綠1") and [b["plate"] for b in near["buses"]] == ["A", "B"], (asked[-1], near)
        proto.tdx_get = lambda path, **q: (429, "")
        assert post_to("/live", {"buses": buses})[0] == 502
        assert post_to("/live", {"buses": []})[0] == 400
        # 錄音：RECORD 存下回應；MOCK 同樣的請求直接重播（過去的時間也行），沒錄到就明說，絕不進路由
        real_file, recordings.FILE = recordings.FILE, TESTS / "_tmp_recordings.json"
        try:
            recordings.mode = lambda: "record"
            _, recorded = post_to("/parse", {"text": "慶生 每人600"})
            assert post_to("/parse", {"text": ""})[0] == 400 and len(recordings.entries()) == 1   # 失敗的不錄
            parser.parse = proto.recommend = None   # 之後誰呼叫就會壞
            recordings.mode = lambda: "mock"
            status, again = post_to("/parse", {"text": "慶生 每人600"})
            assert status == 200 and again["replayed"] and again["recorded_at"].endswith("Z"), again
            assert {k: again[k] for k in recorded} == recorded
            assert post_to("/agent", {**good, "offline": False}) == (404, {"error": recordings.NOT_RECORDED})
            recordings.save("/agent", good, {"status": "done"})
            assert post_to("/agent", {**good, "offline": False})[1]["status"] == "done"   # offline 不算在請求裡
            assert recordings.examples("mock") == []
            req = urllib.request.Request(base + "/parse", b'{"text": "x"}', {"Origin": "http://localhost:5173", "Content-Type": "application/json"})
            try:
                urllib.request.urlopen(req)
            except urllib.error.HTTPError as e:
                assert e.headers["access-control-allow-origin"] == "http://localhost:5173"   # 畫面才讀得到錯誤訊息
            # 展示用的錄音：範例欄列得出來的句子都真的有錄到
            recordings.FILE = real_file
            with urllib.request.urlopen(base + "/examples") as r:
                listed = json.load(r)["sentences"]
            assert len(listed) == 6 and all(post_to("/parse", {"text": s["text"]})[1]["replayed"] for s in listed), listed
            assert {tuple(e["body"]["origin"]) for e in recordings.entries() if e["path"] == "/agent"} == {(24.1213, 120.6793), (24.151, 120.6635), (24.179, 120.7398)}
        finally:
            (TESTS / "_tmp_recordings.json").unlink(missing_ok=True)
            recordings.FILE, recordings.mode, proto.recommend = real_file, lambda: "real", real_recommend
        # /agent 問問題 → /agent/{id}/answer 回答（換成寫好劇本的假模型，不打 Gemini）
        script = iter([{"tool": "retrieve_candidates", "args": {}},
                       {"tool": "ask_user", "args": {"question": "改 19:15？", "proposal": {"field": "dine_at", "value": "2026-11-20T19:15"}}},
                       {"tool": "retrieve_candidates", "args": {}},
                       {"tool": "check_restaurants", "args": {"picks": [{"id": "R1", "fit": "高", "quote": "包廂很適合慶生", "style": "大膽"}]}},
                       *[{"tool": "finish", "args": {}}] * 2])   # 通過的不到召回數量，第一次結束會被擋
        agent.gemini_llm = lambda query: (lambda trace: next(script))
        status, ag = post_to("/agent", good)
        assert status == 200 and ag["status"] == "asking" and ag["options"] == ["同意", "不要"], ag
        assert ag["proposal"] == {"field": "dine_at", "value": "2026-11-20T19:15"}
        status, ag2 = post_to(f"/agent/{ag['session_id']}/answer", {"text": "同意", "accept": True})
        assert status == 200 and ag2["status"] == "done" and ag2["query"]["dine_at"] == "2026-11-20T19:15", ag2
        assert [x["style"] for g in ("recommended", "uncertain", "rejected") for x in ag2[g]] == ["大膽"]   # 畫面要標出保守／大膽
        assert post_to("/agent/nope/answer", {"text": "x"})[0] == 404
        # 抽取資料可能保留沒有座標的店（等 HERE 補）：離線查不到也不能壞，交通判 U
        real_path = api.data_path
        shops = json.loads(real_path().read_text(encoding="utf-8"))["restaurants"]
        tmp = TESTS / "_tmp_restaurants.json"
        tmp.write_text(json.dumps({"restaurants": [{k: v for k, v in r.items() if k not in ("lat", "lng")} if r["id"] == "R1" else r
                                                   for r in shops]}, ensure_ascii=False), encoding="utf-8")
        api.data_path = lambda: tmp
        try:
            status, ag = post_to("/agent", {**good, "planner": "rule"})
            r1 = next(x for g in ("recommended", "uncertain", "rejected") for x in ag[g] if x["id"] == "R1")
            assert status == 200 and r1["state"] == "U" and r1["lat"] is None and r1["checks"]["transit"]["reason"] == "缺座標，查不到公車", r1
        finally:
            api.data_path = real_path
            tmp.unlink()
        # 找不到情境相符的店：說清楚是資料裡沒有、所以沒查公車，並說明用的是哪份資料
        status, ag = post_to("/agent", {**good, "context": "咖啡廳", "planner": "rule"})
        assert status == 200 and not ag["recommended"] and not ag["rejected"], ag
        assert "沒有和「咖啡廳」相符的餐廳" in ag["notes"][-1] and "沒有查公車" in ag["notes"][-1], ag["notes"]
        assert "換個料理或場合" in ag["notes"][-1], ag["notes"]   # 找不到就建議怎麼改
        assert f"共 {len(json.loads(api.data_path().read_text(encoding='utf-8'))['restaurants'])} 家" in ag["notes"][-1]
        with urllib.request.urlopen(base + "/health") as r:
            assert json.load(r)["ok"]
        # 後端只提供 API，不提供畫面；/demo 底下一律重播錄音
        def page(path):
            with urllib.request.urlopen(base + path) as r:
                return r.headers, r.read().decode()
        for path in ("/", "/app.js", "/config.json", "/demo/"):
            with self.assertRaises(urllib.error.HTTPError) as e:
                page(path)
            assert e.exception.code == 404, path
        # 只讓自己的網站呼叫：本機，以及 WEB_ORIGINS 列的網址（* 代表預覽網址會變的那段）
        allowed = re.compile(api.web_origins("https://bus.vercel.app, https://bus-*-maru.vercel.app")).fullmatch
        for origin in ("http://localhost:5173", "http://127.0.0.1:8000", "https://bus.vercel.app", "https://bus-git-fix-maru.vercel.app"):
            assert allowed(origin), origin
        for origin in ("https://evil.com", "https://bus.vercel.app.evil.com", "https://bus-x.evil.com/-maru.vercel.app", "http://localhost.evil.com"):
            assert not allowed(origin), origin
        assert not re.compile(api.web_origins("")).fullmatch("https://bus.vercel.app")
        sentence = json.loads(page("/demo/examples")[1])["sentences"][0]["text"]
        assert post_to("/demo/parse", {"text": sentence})[1]["replayed"]
        assert post_to("/demo/agent", good) == (404, {"error": recordings.NOT_RECORDED})   # 沒錄到也不連外
        with urllib.request.urlopen(base + "/openapi.json") as r:
            assert "/recommend" in json.load(r)["paths"]
        server.should_exit = True


class UserGeminiTest(unittest.TestCase):
    """使用者自己的 Gemini API key 與模型：只在那一次請求用，不保存。"""

    def setUp(self):
        from fastapi.testclient import TestClient
        self.client = TestClient(api.app)
        for p in (mock.patch.object(recordings, "mode", lambda: "real"), mock.patch.dict(os.environ, {"GEMINI_API_KEY": "server-key"})):
            p.start()
            self.addCleanup(p.stop)
        self.seen = []

        def fake(text, now=None):
            self.seen.append((settings.gemini_key(), settings.gemini_user.get().model))
            return {"request": {}, "tags": {"occasions": [], "companions": [], "aspects": []}, "people": None, "origin_text": None, "questions": [], "ready": True, "notes": []}
        p = mock.patch.object(parser, "parse", fake)
        p.start()
        self.addCleanup(p.stop)

    def test_uses_own_key_for_one_request_only(self):
        self.client.post("/parse", json={"text": "火鍋"}, headers={"X-Gemini-Key": "my-key", "X-Gemini-Model": "gemini-3.1-flash-lite"})
        self.client.post("/parse", json={"text": "火鍋"})
        assert self.seen == [("my-key", "gemini-3.1-flash-lite"), ("server-key", "")], self.seen

    def test_works_without_server_key(self):
        del os.environ["GEMINI_API_KEY"]
        assert self.client.post("/parse", json={"text": "火鍋"}).status_code == 503
        self.client.post("/parse", json={"text": "火鍋"}, headers={"X-Gemini-Key": "my-key"})
        assert self.seen == [("my-key", "")], self.seen

    def test_rejects_model_not_listed(self):
        r = self.client.post("/parse", json={"text": "火鍋"}, headers={"X-Gemini-Model": "gemini-expensive"})
        assert r.status_code == 400 and "模型" in r.json()["error"] and not self.seen, r.text

    def test_lists_models(self):
        ids = [m["id"] for m in self.client.get("/models").json()["models"]]
        assert ids == list(setting("gemini", "choices")) and setting("gemini", "model") in ids

    def test_agent_session_does_not_keep_key(self):
        """agent 的對話會存在記憶體：每一步都用那次請求帶來的 key，不能把第一次的 key 留著。"""
        from google import genai
        used = []

        class Client:
            def __init__(self, api_key, **_):
                used.append(api_key)
                raise RuntimeError("stop")
        with mock.patch.object(genai, "Client", Client):
            llm = agent.gemini_llm({"context": "火鍋", "budget": 300, "dine_at": "2026-12-20T18:00", "origin": "24.1,120.6", "walk": 10, "meal": 90})
            assert used == []
            for key in ("key-1", "key-2"):
                token = settings.gemini_user.set(settings.GeminiUser(key, ""))
                with self.assertRaises(RuntimeError):
                    llm([])
                settings.gemini_user.reset(token)
        assert used == ["key-1", "key-2"]


if __name__ == "__main__":
    unittest.main()
