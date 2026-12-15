"""判定規則、公車方案與排序。不呼叫 Gemini 與 TDX。"""
from datetime import datetime
from datetime import timedelta
import argparse
import os
import unittest

import paths  # noqa: F401  先設好模組路徑
from settings import setting  # noqa: E402
from proto import (F, T, U, boarding, check_boarding, check_budget, price_fit, check_hours, check_route, check_transfers, combine, enrich, eta_fetcher, here_lookup, here_match, here_search, hours_on, in_time, city_bus, city_route, live_bus, near_buses, recommend, score, transit_burden, without_waiting)


class ProtoTest(unittest.TestCase):
    def test_proto(self):
        # 對應 openspec/.../constraint-checking/spec.md 的情境
        assert check_budget([400, 800], 600)[0] == U          # 區間跨預算
        assert check_budget([700, 900], 600)[0] == F          # 下界超過預算
        assert check_budget([200, 500], 600)[0] == T
        assert check_budget(None, 600)[0] == U
        # 價格要接近預算：上限不到預算六成的標「偏低」，仍算在預算內（T），只是排後面
        assert price_fit([499, 499], 1000) == "偏低" and price_fit([1, 200], 500) == "偏低"
        assert price_fit([400, 600], 1000) == "接近" and price_fit([400, 600], 500) == "接近" and price_fit(None, 500) == "不明"
        # 預算只當上限（cap_only）：便宜的不標「比預算低很多」，排序也不扣分；超過的照樣不行
        assert check_budget([1, 100], 300, cap_only=True) == (T, "1–100 元，在 300 元內")
        assert check_budget([400, 500], 300, cap_only=True)[0] == F and check_budget([200, 400], 300, cap_only=True)[0] == U
        # 不限預算（None）：多貴、多便宜、查不到價格都算通過，排序也不看價格
        assert check_budget([9000, 9000], None) == check_budget(None, None) == (T, "不限預算")
        assert price_fit([1, 200], None) == "不限"
        assert check_budget([499, 499], 1000) == (T, "499 元，在 1000 元內，但比預算低很多")
        assert check_budget([400, 600], 1000) == (T, "400–600 元，在 1000 元內")
        arrive = datetime(2026, 11, 20, 18, 50)
        assert check_hours([["11:00", "19:00"]], arrive, 90)[0] == F   # 用餐超過打烊
        assert check_hours([["11:00", "22:00"]], arrive, 90)[0] == T
        assert check_hours(None, arrive, 90)[0] == U
        assert check_hours([["11:30", "14:00"], ["17:30", "21:00"]], arrive, 90)[0] == T  # 晚上時段
        assert check_hours([["11:30", "14:00"], ["17:30", "20:00"]], arrive, 90)[0] == F
        assert check_hours([["17:00", "00:00"]], arrive, 90)[0] == T                       # 跨午夜
        assert check_hours([["17:00", "24:00"]], arrive, 90)[0] == T
        assert check_hours([["11:00", "22:00"]], arrive, 90, closed=[4])[0] == F           # 2026-11-20 是週五
        dep19 = datetime(2026, 11, 20, 19, 0)
        # 粗篩不呼叫 TDX：只有早餐店時 get_plans 一次都不會被叫到
        calls = []
        args = argparse.Namespace(context="湯包", budget=300, dine_at="2026-11-20T19:00", origin="24.13,120.68", walk=10, meal=90, k=5)
        shop = {"id": "B", "name": "湯包早餐", "lat": 24.13, "lng": 120.68, "price": None,
                "hours": [["05:30", "11:30"]], "closed_weekdays": [], "reviews": ["湯包很好吃"]}
        ok_, maybe_, no_, _ = recommend(args, [shop], lambda *a: calls.append(a) or [])
        assert not calls and not ok_ and not maybe_ and no_[0]["checks"]["營業"][0] == F
        walk = lambda d: {"type": "pedestrian", "travelSummary": {"duration": d}}
        dep = datetime(2026, 11, 20, 19, 0)
        route = lambda *secs, start="2026-11-20T18:30:00", end="2026-11-20T18:55:00": {"start_time": start, "end_time": end, "sections": list(secs)}
        assert check_route(route(walk(720)), 10, dep)[0] == F    # 單段步行上限
        assert check_route(route(walk(300), {"type": "drive"}), 10, dep)[0] == F
        assert check_route(route(walk(300), {"type": "transit"}, walk(400)), 10, dep)[0] == T
        # 使用者說的是訂位時間：19:00 訂位，19:04 到在緩衝內、19:21 到不行；要出發的時間已經過了也不行
        ends = lambda hm: route(walk(300), end=f"2026-11-20T{hm}:00")
        assert check_route(ends("19:04"), 10, dep, slack=20) == (T, "走路就到，不用搭公車，會比訂位晚 4 分到（緩衝內）")
        assert check_route(ends("19:21"), 10, dep, slack=20) == (F, "19:21 才到，比訂位的 19:00 晚 21 分")
        assert setting("defaults", "late_max_min") == 5   # 訂位最多晚到 5 分
        assert check_route(route(walk(659)), 10, dep)[0] == T and check_route(route(walk(660)), 10, dep)[0] == F   # 10 分 59 秒算 10 分：大於 10 分才排除
        assert check_route(route(walk(300), end="2026-11-20T19:05:40"), 10, dep, slack=5)[0] == T   # 同理，晚 5 分 40 秒算 5 分
        assert check_route(ends("19:05"), 10, dep, slack=5)[0] == T and check_route(ends("19:06"), 10, dep, slack=5)[0] == F
        assert check_route(ends("18:55"), 10, dep, now=datetime(2026, 11, 20, 18, 40)) == (F, "要 18:30 出發，已經來不及")
        assert check_route(ends("18:55"), 10, dep, now=datetime(2026, 11, 20, 18, 20))[0] == T
        assert combine([T, U, T]) == U and combine([T, U, F]) == F and combine([T, T]) == T  # 有 U 無 F
        # D033：加權分數過門檻就推薦；情境查不到扣得少，其他項查不到還是暫定；程式查的有 F 一律排除；情境是 AI 判的，F 只降成暫定
        from proto import match, verdict
        six = {k: (T, "") for k in ("情境", "預算", "交通", "上車", "轉乘", "營業")}
        assert match(six) == 1 and verdict(six) == T
        assert verdict({**six, "情境": (U, "評論沒提到")}) == T and 0.85 <= match({**six, "情境": (U, "")}) < 1
        assert verdict({**six, "營業": (U, "")}) == U and verdict({**six, "情境": (F, "")}) == U and verdict({**six, "交通": (F, "")}) == F
        assert verdict({**six, "情境": (U, ""), "預算": (U, "")}) == U
        five = {k: v for k, v in six.items() if k != "情境"}                            # 對照組沒有情境這項：照舊全 T 才過
        assert verdict(five) == T and all(verdict({**five, k: (U, "")}) == U for k in five)
        # 交通負擔（式 4.4 的 u_walk、u_wait、u_ride_transfer 原料）：步行、候車、乘車分鐘與轉乘次數
        sec = lambda typ, dep, arr: {"type": typ, "departure": {"time": f"2026-11-20T{dep}:00"}, "arrival": {"time": f"2026-11-20T{arr}:00"},
                                     "travelSummary": {"duration": 0}}
        trip = {"start_time": "2026-11-20T19:00:00", "end_time": "2026-11-20T19:50:00", "transfers": 1, "sections": [
            sec("pedestrian", "19:00", "19:05"), sec("transit", "19:09", "19:29"),     # 候車 4 分
            sec("pedestrian", "19:29", "19:31"), sec("transit", "19:37", "19:47"),     # 轉乘候車 6 分
            sec("pedestrian", "19:47", "19:50")]}
        dep19 = datetime(2026, 11, 20, 19, 0)
        end1950 = datetime(2026, 11, 20, 19, 50)
        assert transit_burden(trip, end1950) == {"walk": 10, "wait": 10, "ride": 30, "transfers": 1}
        assert transit_burden(trip, end1950 + timedelta(minutes=3))["wait"] == 13   # 比訂位早到 3 分，在店門口等
        assert transit_burden(trip, dep19)["wait"] == 10                              # 遲到不會變成負的
        # 式 4.4：情境加分、餐費與交通負擔扣分；權重與尺度在 config.toml [ranking]（暫定值，O006）
        zero = {"walk": 0, "wait": 0, "ride": 0, "transfers": 0}
        # Proposal 4.6：權重非負、總和為 1
        weights = [setting("ranking", k) for k in ("w_sem", "w_food", "w_walk", "w_wait", "w_ride_transfer")]
        assert min(weights) >= 0 and abs(sum(weights) - 1) < 1e-9, weights
        # 餐費扣的是「比預算便宜多少」：0.4·1 − 0.2·(600 − 400)/600
        base = 0.4 - 0.2 / 3
        assert abs(score(1.0, [200, 400], 600, zero) - base) < 1e-9 and score(1.0, [300, 600], 600, zero) == 0.4
        assert abs(score(1.0, [200, 400], 600, {**zero, "walk": 30}) - base + 0.15) < 1e-9
        assert abs(score(1.0, [200, 400], 600, {**zero, "walk": 99}) - base + 0.15) < 1e-9   # 超過尺度上限夾到 1
        assert score(1.0, [1, 200], None, zero) == score(1.0, None, None, zero) == 0.4   # 不限預算：餐費不扣分
        assert abs(score(0.0, [600, 600], 600, {"walk": 0, "wait": 15, "ride": 60, "transfers": 1}) + 0.05 + 0.1125) < 1e-9
        # 式 4.2 轉乘：前段抵達 + 轉乘步行 + 緩衝 ≤ 後段發車；次數 ≤ N_max（緩衝與上限在 config.toml [defaults]，暫定，O008）
        assert check_transfers(trip, buffer_min=3, max_transfers=2)[0] == T          # 19:31 走到，+3 = 19:34 ≤ 19:37
        assert check_transfers(trip, buffer_min=7, max_transfers=2)[0] == F          # 19:38 > 19:37 接不上
        assert check_transfers(trip, buffer_min=3, max_transfers=0)[0] == F          # 轉乘 1 次超過上限 0
        assert check_transfers({**trip, "transfers": 0, "sections": trip["sections"][:3]}, 3, 0)[0] == T
        # TDX 把轉乘的等車寫成 waiting 一段：要當成候車，不是走到下一站牌，否則每條轉車路線都會被判接不上
        waited = {**trip, "sections": [*trip["sections"][:3], sec("waiting", "19:31", "19:37"), *trip["sections"][3:]]}
        plain = without_waiting(waited)
        assert plain == trip
        assert check_transfers(plain, 3, 2)[0] == T and transit_burden(plain, end1950) == transit_burden(trip, end1950)
        # 式 4.1 上車（N1 即時到站）：ready = 走到站 + 緩衝；ready ≤ 公車到站 ≤ ready + W_max
        bus = {"type": "transit", "transport": {"name": "300"}, "departure": {"time": "2026-11-20T19:09:00", "place": {"name": "臺中車站"}},
               "arrival": {"time": "2026-11-20T19:29:00", "place": {"name": "勤美"}}}
        first = {"start_time": "2026-11-20T19:00:00", "transfers": 0, "sections": [sec("pedestrian", "19:00", "19:05"), bus]}
        eta = lambda *secs, stop="臺中車站", route_no="300": {"StopName": {"Zh_tw": stop}, "RouteName": {"Zh_tw": route_no},
            "SrcUpdateTime": "2026-11-20T19:00:00+08:00", "Estimates": [{"PlateNumb": f"P{i}", "EstimateTime": x} for i, x in enumerate(secs)]}
        # ready 19:07（19:05 到站＋2 分）；W_max 15 → 19:07–19:22
        assert check_boarding(first, [eta(600)], dep19, 2, 15)[0] == T                        # 19:10 到站
        assert check_boarding(first, [eta(300, 1500)], dep19, 2, 15)[0] == F                  # 19:05 趕不上、19:25 等太久
        assert check_boarding(first, [eta(300)], dep19, 2, 15)[0] == U                        # 只知道 19:05 那班，之後不知道
        assert check_boarding(first, [eta(600, stop="別站")], dep19, 2, 15)[0] == U            # 對不到站位
        assert check_boarding(first, [], dep19, 2, 15)[0] == U
        # 式 4.1 的 t_ready 從使用者出發時刻算：18:55 出發、走 5 分、緩衝 2 分 → 19:02 可上車，19:03 那班趕得上
        assert check_boarding(first, [eta(180)], dep19 - timedelta(minutes=5), 2, 15)[0] == T
        # 沒有即時資料（出發時間超出即時預估範圍）時用方案的表定發車 19:09
        assert check_boarding(first, None, dep19, 2, 15)[0] == T
        assert check_boarding(first, None, dep19, 2, 15)[1] == "300 班表 19:09 到「臺中車站」，你 19:07 可上車；尚未確認即時到站"
        assert check_boarding(first, None, dep19, 2, 1)[0] == F                       # 19:09 > 19:07 + 1
        # 判定依據分開記：班表、即時（查了但沒資料也算）、不用搭公車就沒有
        assert boarding(first, lambda *_: None)[2] == "timetable" and boarding(first, lambda *_: [])[2] == "live"
        assert boarding({**first, "sections": first["sections"][:1]}, lambda *_: None)[2] is None
        # N1 只在出發時間落在即時範圍內才查（否則回 None → 用表定），同一路線只查一次；失敗回空清單 → U
        fetched = []
        fake_call = lambda path: fetched.append(path) or (200, "[1]")
        get = eta_fetcher(fake_call, now=lambda: dep19 - timedelta(minutes=10))
        assert get("300", dep19) == [1] and get("300", dep19) == [1] and len(fetched) == 1
        assert get("309", dep19 + timedelta(hours=3)) is None and len(fetched) == 1
        assert eta_fetcher(lambda path: (429, ""), now=lambda: dep19)("300", dep19) == []
        # 排序：情境分數相同時，交通負擔小的店排前面；每店代表路線取分數最高的全 T 路線（式 4.4、D008）
        leg = lambda typ, a, b, secs=0: {"type": typ, "departure": {"time": f"2026-11-20T{a}:00", "place": {"name": "站"}},
                                         "arrival": {"time": f"2026-11-20T{b}:00"}, "travelSummary": {"duration": secs},
                                         "transport": {"name": "300"}}
        plan = lambda walk_end, bus_end: {"start_time": "2026-11-20T19:00:00", "end_time": f"2026-11-20T{bus_end}:00",
                                          "travel_time": 1800, "transfers": 0, "sections": [
                                              leg("pedestrian", "19:00", walk_end, 300), leg("transit", walk_end, bus_end)]}
        shop2 = lambda i: {"id": i, "name": i, "lat": 24.1, "lng": 120.6, "price": [200, 400],
                           "hours": [["11:00", "23:00"]], "closed_weekdays": [], "reviews": ["慶生很適合"]}
        routes = {"FAR": [plan("19:09", "19:30")], "NEAR": [plan("19:09", "19:30"), plan("19:02", "19:30")]}
        args2 = argparse.Namespace(context="慶生", budget=600, dine_at="2026-11-20T19:30", origin="24.13,120.68", walk=10, meal=90, k=5)
        ok_, _, _, _ = recommend(args2, [shop2("FAR"), shop2("NEAR")], lambda o, r, d, w: routes[r["id"]])
        assert [x["r"]["id"] for x in ok_] == ["NEAR", "FAR"]
        assert ok_[0]["route"]["sections"][0]["arrival"]["time"].endswith("19:02:00") and ok_[0]["score"] > ok_[1]["score"]
        # 上車與轉乘查核接進主流程：要等 35 分（超過候車上限）的方案 → 上車 F
        late = {**plan("19:05", "19:50"), "sections": [leg("pedestrian", "19:00", "19:05", 300), leg("transit", "19:40", "19:50")]}
        _, _, no_, _ = recommend(argparse.Namespace(**{**vars(args2), "dine_at": "2026-11-20T19:50"}), [shop2("LATE")], lambda *a: [late])
        assert no_[0]["checks"]["上車"][0] == F and no_[0]["checks"]["轉乘"][0] == T
        # 查店家資料（HERE Geocoding & Search）：營業時間取出發當天那幾段；週末另有時段就用週末的
        oh = [{"text": ["週一-週五: 11:00 - 22:00", "週六, 週日: 10:30 - 22:00"], "structured": [
            {"start": "T110000", "duration": "PT11H00M", "recurrence": "FREQ:DAILY;BYDAY:MO,TU,WE,TH,FR"},
            {"start": "T103000", "duration": "PT11H30M", "recurrence": "FREQ:DAILY;BYDAY:SA,SU"},
            {"start": "T170000", "duration": "PT08H00M", "recurrence": "FREQ:DAILY;BYDAY:FR"}]}]
        fri, sat = datetime(2026, 11, 20, 19, 0), datetime(2026, 11, 21, 19, 0)
        assert hours_on(oh, fri) == ([["11:00", "22:00"], ["17:00", "01:00"]], False)   # 跨午夜照 check_hours 的寫法
        assert hours_on(oh, sat) == ([["10:30", "22:00"]], False)
        assert hours_on([{"structured": [{"start": "T000000", "duration": "PT00:00M", "recurrence": "FREQ:DAILY;BYDAY:FR"}]}], fri) == ([], True)
        assert hours_on([{"structured": [{"start": "T110000", "duration": "PT1H", "recurrence": "FREQ:DAILY;BYDAY:MO"}]}], fri) == (None, False)  # 當天沒資料＝未知
        # 對店：店名互相包含、而且離影片給的座標夠近才算同一家；沒有座標就只看店名
        item = lambda title, lat, lng, **kw: {"title": title, "id": f"here:{title}", "position": {"lat": lat, "lng": lng},
                                               "address": {"label": f"台中市{title}"}, **kw}
        near, far = item("春水堂 四維店", 24.1515, 120.6636, openingHours=oh), item("春水堂", 24.30, 120.80, openingHours=oh)
        with_xy = {"id": "S", "name": "春水堂（四維）", "lat": 24.151, "lng": 120.6635, "price": [100, 200], "hours": None, "closed_weekdays": []}
        assert here_match(with_xy, [far, near]) is near
        assert here_match(with_xy, [far]) is None                                     # 21 公里外的同名店不算
        assert here_match(with_xy, [item("鼎王麻辣鍋", 24.1515, 120.6636)]) is None     # 店名對不上不算
        no_xy = {**with_xy, "lat": None, "lng": None}
        assert here_match(no_xy, [far]) is far
        # 只補影片語料缺的欄位（營業時間、座標、地址），不改影片已有的；價格 HERE 沒有，照舊；記下補了哪些
        shop, filled = enrich(no_xy, near, fri)
        assert shop["hours"] == [["11:00", "22:00"], ["17:00", "01:00"]] and (shop["lat"], shop["lng"]) == (24.1515, 120.6636)
        assert shop["price"] == [100, 200] and shop["address"] == "台中市春水堂 四維店" and shop["here_id"] == "here:春水堂 四維店"
        assert filled == ["營業時間", "座標", "地址"]
        kept, filled = enrich({**with_xy, "hours": [["09:00", "18:00"]], "address": "影片的地址"}, near, fri)
        assert kept["hours"] == [["09:00", "18:00"]] and kept["lat"] == 24.151 and kept["address"] == "影片的地址" and filled == []
        shut, filled = enrich(no_xy, item("春水堂", 24.15, 120.66, openingHours=[{"structured": [
            {"start": "T000000", "duration": "PT00:00M", "recurrence": "FREQ:DAILY;BYDAY:FR"}]}]), fri)
        assert shut["closed_weekdays"] == [4] and shut["hours"] == [["00:00", "00:00"]] and filled == ["公休日", "座標", "地址"]
        # 查詢只送店名與座標；同一家查過就用快取，不重查
        calls = []
        fake = lambda q, at: calls.append((q, at)) or [near]
        look = here_lookup(fake, {})
        assert look(with_xy, fri)[1] == ["營業時間", "地址"] and look(with_xy, fri)[1] == ["營業時間", "地址"] and len(calls) == 1
        assert calls[0] == ("春水堂（四維）", (24.151, 120.6635))
        # 事先查過的店（語料步驟 10 存了 geo_source）不再連網：座標用存好的，營業時間照出發當天從存好的 opening_hours 算
        offline_look = here_lookup(lambda q, at: 1 / 0, {})
        stored = {**with_xy, "geo_source": "here", "opening_hours": oh, "address": "存好的地址"}
        shop, filled = offline_look(stored, sat)
        assert shop["hours"] == [["10:30", "22:00"]] and shop["lat"] == 24.151 and shop["address"] == "存好的地址" and filled == ["營業時間"]
        assert offline_look({**no_xy, "geo_source": "none"}, fri) == ({**no_xy, "geo_source": "none"}, [])   # 查過但找不到：也不重查
        # 沒有 HERE 金鑰：存好的資料照用，要連網的就當查不到，不能整個停掉
        key = os.environ.pop("HERE_API_KEY", None)
        assert here_search("春水堂", None) == []
        assert here_lookup()(stored, sat)[0]["hours"] == [["10:30", "22:00"]]
        if key:
            os.environ["HERE_API_KEY"] = key
        # TDX 給的方案全都會遲到：提早一點再問一次；有一條來得及就不重問
        trip_at = lambda a, b: {"start_time": f"2026-11-20T{a}:00", "end_time": f"2026-11-20T{b}:00"}
        late_, good_ = [trip_at("19:05", "19:25")], [trip_at("18:30", "18:55")]
        asked, noon = [], datetime(2026, 11, 20, 12, 0)
        ask = lambda reply: lambda when: asked.append(when) or reply(when)
        assert in_time(ask(lambda when: late_ if when == fri else good_), fri, noon) == good_
        assert asked == [fri, fri - timedelta(minutes=setting("tdx", "retry_earlier_min"))]
        asked.clear()
        assert in_time(ask(lambda when: late_ + good_), fri, noon) == late_ + good_ and len(asked) == 1
        assert in_time(ask(lambda when: late_), fri, noon) == late_       # 再問還是遲到：照舊交給查核判不通過
        assert in_time(ask(lambda when: 429), fri, noon) == 429 and in_time(ask(lambda when: []), fri, noon) == []
        assert in_time(ask(lambda when: late_ if when == fri else 429), fri, noon) == late_
        # TDX 查不到路線：走路就到的直接走；走不到的換個時間再查一次，還是沒有就回原本的結果
        from proto import search_routes
        near, far, start = {"lat": 24.1214, "lng": 120.6793}, {"lat": 24.16, "lng": 120.6793}, "24.1213,120.6793"
        calls = []
        def tdx_says(*replies):
            calls.clear()
            return lambda at, by: calls.append((at, by)) or replies[len(calls) - 1]
        (walk,) = search_routes(tdx_says(404), start, near, fri, 10, "arrival", noon)
        assert len(calls) == 1 and [s["type"] for s in walk["sections"]] == ["pedestrian"] and walk["end_time"] == (fri - timedelta(minutes=5)).isoformat()
        assert check_route(walk, 10, fri) == (T, "走路就到，不用搭公車") and check_transfers(walk, 3, 2)[0] == T
        assert search_routes(tdx_says([]), start, near, fri, 10, "depart", noon)[0]["start_time"] == fri.isoformat()
        assert search_routes(tdx_says(404, good_), start, far, fri, 10, "arrival", noon) == good_
        assert calls[1] == (fri - timedelta(minutes=setting("tdx", "retry_depart_min")), "depart")
        assert search_routes(tdx_says([], good_), start, far, fri, 10, "depart", noon) == good_ and calls[1][0] > fri
        assert search_routes(tdx_says(404, 404), start, far, fri, 10, "arrival", noon) == 404 and len(calls) == 2
        assert search_routes(tdx_says([], 404), start, far, fri, 10, "arrival", noon) == []
        assert search_routes(tdx_says(429), start, far, fri, 10, "arrival", noon) == 429      # 額度用完再查也沒用
        # 時間抓大約：早到一點、吃到打烊後一點都算可以，理由寫明；差太多仍不行
        six = datetime(2026, 11, 20, 19, 46)
        assert check_hours([["12:00", "21:00"]], six, 90, slack=20) == (T, "19:46 到、21:16 吃完，比 21:00 打烊晚 16 分（緩衝內），用餐抓短一點")
        assert check_hours([["12:00", "20:55"]], six, 90, slack=20)[0] == F
        assert check_hours([["20:00", "23:00"]], six, 90, slack=20) == (T, "19:46 到，20:00 才開，等 14 分（緩衝內）")
        assert check_hours([["12:00", "21:30"]], six, 90, slack=20)[1] == "19:46 到、21:16 吃完，21:30 打烊前"
        # 宵夜：半夜還在前一天的營業時段裡（17:00–02:00）也算有開；前一天公休或早就打烊就不算
        half = datetime(2026, 11, 20, 0, 10)
        assert check_hours([["17:00", "02:00"]], half, 90, night=[["17:00", "02:00"]]) == (T, "00:10 到、01:40 吃完，02:00 打烊前")
        assert check_hours([["17:00", "02:00"]], half, 90)[0] == F and check_hours([["11:00", "14:00"]], half, 90, night=[["11:00", "14:00"]])[0] == F
        assert check_hours([["17:00", "02:00"]], half.replace(hour=3), 90, night=[["17:00", "02:00"]])[0] == F
        assert check_hours([["00:00", "00:00"]], half, 90, closed=[half.weekday()], night=[["17:00", "02:00"]])[0] == T   # 今天公休，昨晚開到兩點
        owl = {"structured": [{"start": "T170000", "duration": "PT09H00M", "recurrence": "FREQ:DAILY;BYDAY:TH"}]}
        from proto import fill_hours
        assert fill_hours({}, [owl], half)[0]["night_hours"] == [["17:00", "02:00"]]    # 11/20 是週五，前一天週四有開
        # 即時到站看板：同一站名兩個方向都有車，用「上車站排在下車站前面」決定方向
        def n1(stop, direction, seq, **kw):
            return {"RouteName": {"Zh_tw": "89"}, "StopName": {"Zh_tw": stop}, "Direction": direction, "StopSequence": seq,
                    "StopStatus": 0, "SrcUpdateTime": "2026-12-10T18:00:00+08:00", **kw}
        etas = [n1("車站", 0, 48, EstimateTime=60), n1("郵局", 0, 40), n1("車站", 1, 10, EstimateTime=400), n1("郵局", 1, 20)]
        at = datetime(2026, 12, 10, 18, 0, 30)
        live = lambda rows, **u: live_bus({"bus": "89", "from": "車站", "to": "郵局", **u}, rows, at)
        assert live(etas) == {"minutes": 6, "time": None, "status": None}          # 400 秒 − 資料已過 30 秒
        assert live([n1("車站", 1, 10, EstimateTime=40), n1("郵局", 1, 20)])["status"] == "即將進站"
        waiting = [n1("車站", 1, 10, StopStatus=1, NextBusTime="2026-12-10T18:30:00+08:00"), n1("郵局", 1, 20)]
        assert live(waiting) == {"minutes": None, "time": "18:30", "status": None}  # 還沒發車：下一班的時刻
        assert live([n1("車站", 1, 10, StopStatus=3), n1("郵局", 1, 20)])["status"] == "末班車已過"
        assert live([n1("車站", 1, 10, StopStatus=4), n1("郵局", 1, 20)])["status"] == "今天沒開"
        # 車牌：下一班到上車站的是哪一台；選定那台後，查它還幾分到下車站（前面別台車的時間不能拿來用）
        from proto import ride_minutes, plate_at
        my = {"bus": "89", "from": "車站", "to": "郵局"}
        rows = [n1("車站", 1, 10, EstimateTime=400, PlateNumb="AAA-1"), n1("郵局", 1, 20, EstimateTime=900, PlateNumb="AAA-1")]
        assert plate_at(my, rows, at) == "AAA-1" and ride_minutes(my, rows, at, "AAA-1") == 14
        assert ride_minutes(my, rows, at, "BBB-2") is None
        assert plate_at(my, [n1("車站", 1, 10, EstimateTime=400, PlateNumb="-1"), n1("郵局", 1, 20)], at) is None
        both = [n1("郵局", 1, 20, EstimateTime=100, PlateNumb="BBB-2", Estimates=[{"PlateNumb": "BBB-2", "EstimateTime": 100}, {"PlateNumb": "AAA-1", "EstimateTime": 900}])]
        assert ride_minutes(my, both, at, "AAA-1") == 14
        # 路線圖：上車站到下車站每一站還幾分、那台車開到哪（at：下一個要到的是第幾站，負的＝還差幾站才到上車站）
        from proto import stop_line, stops_between
        sub = lambda stop, seq, sec=None, plate="AAA-1", **kw: n1(stop, 1, seq, SubRouteUID="T89", **({"EstimateTime": sec, "PlateNumb": plate, "Estimates": [{"PlateNumb": plate, "EstimateTime": sec}]} if sec is not None else {}), **kw)
        run = [sub("前站", 9, 100), sub("車站", 10, 400), sub("公園", 11, 520), sub("郵局", 20, 900), sub("後站", 21, 990)]
        assert stop_line(my, run, at) == {"plate": "AAA-1", "at": -1, "stops": [{"name": "車站", "minutes": 6}, {"name": "公園", "minutes": 8}, {"name": "郵局", "minutes": 14}]}
        # 前面有別台車：已經搭上 AAA-1，公園那站還是算 AAA-1 的時間
        ahead = [sub("車站", 10), sub("公園", 11, 20, "BBB-2", ), sub("郵局", 20, 300, "BBB-2")]
        ahead[1]["Estimates"].append({"PlateNumb": "AAA-1", "EstimateTime": 330})
        assert stop_line(my, ahead, at, "AAA-1") == {"plate": "AAA-1", "at": 1, "stops": [{"name": "車站", "minutes": None}, {"name": "公園", "minutes": 5}, {"name": "郵局", "minutes": None}]}
        assert stop_line(my, [sub("車站", 10), sub("郵局", 20)], at) is None and stop_line(my, [], at) is None
        # 到上車站的每一班：幾分後到、那台車幾分後到下車站（轉乘接不接得到要用）
        from proto import arrivals
        both = [sub("車站", 10, 60, "BBB-2"), sub("郵局", 20, 300, "BBB-2")]
        both[0]["Estimates"].append({"PlateNumb": "AAA-1", "EstimateTime": 900}); both[1]["Estimates"].append({"PlateNumb": "AAA-1", "EstimateTime": 1500})
        assert arrivals(my, both, at) == [{"plate": "BBB-2", "minutes": 0, "to_minutes": 4}, {"plate": "AAA-1", "minutes": 14, "to_minutes": 24}]
        assert arrivals(my, [sub("車站", 10, 400, "-1"), sub("郵局", 20)], at) == [{"plate": None, "minutes": 6, "to_minutes": None}] and arrivals(my, [], at) == []
        net = {"stations": {"a": {"name": "車站"}, "b": {"name": "公園"}, "c": {"name": "郵局(中山路)"}}, "routes": [{"name": "89", "stations": ["c", "b", "a", "b", "c"]}]}
        from proto import stops_on
        assert stops_on(net, "88", "車站", "郵局") == [] and [s["name"] for s in stops_on(net, "89", "車站", "郵局(中山路)")][0] == "車站"   # 畫地圖用
        assert stops_between(net, "89", "車站", "郵局(中山路)") == ["車站", "公園", "郵局(中山路)"]
        assert stops_between(net, "89", "車站", "郵局(中正路)") == ["車站", "公園", "郵局(中正路)"]   # 站牌寫法不同，去掉括號再比
        # 同一站上車、也到得了下車站的其他路線（轉乘接不到時可以改搭）；反方向、繞太遠的不算
        from proto import direct_buses, direct_rides
        # 附近每一站都看：走得到的站上車、下車走得到店。同一路車只留走最少的；反方向不算
        town = {"stations": {str(i): {"name": n, "lat": la, "lng": 120.6} for i, (n, la) in enumerate([("遠站", 24.1), ("近站", 24.103), ("店前", 24.15), ("過頭", 24.2)])},
                "routes": [{"name": "1", "toward": "過頭", "stations": ["0", "1", "2", "3"]}, {"name": "2", "stations": ["0", "2"]}, {"name": "3", "stations": ["2", "1"]}, {"name": "4", "stations": ["1", "3"]}]}
        rides = direct_rides(town, (24.103, 120.6), (24.15, 120.6), 600)
        assert [(x["bus"], x["from"], x["to"], x["walk_in"], x["walk"]) for x in rides] == [("1", "近站", "店前", 0, 0), ("2", "遠站", "店前", 5, 0)], rides
        assert rides[0]["toward"] == "過頭" and rides[0]["minutes"] == 2 and rides[0]["from_location"] == {"lat": 24.103, "lng": 120.6} and rides[0]["to_location"]["lat"] == 24.15
        # 上車站已經由 TDX 選好：只看它旁邊的站牌，下車照樣走得到店就好
        assert [x["bus"] for x in direct_rides(town, (24.103, 120.6), (24.15, 120.6), 600, start_meters=100)] == ["1"]
        # 用站名找站牌：臺／台都認得，完全同名的排前面；對面的站牌（同名、很近）併成一個，同名但在別處的分開列
        from proto import find_stations
        poles = {"stations": {str(i): {"name": n, "lat": la, "lng": 120.6} for i, (n, la) in enumerate([("臺中公園口", 24.2), ("臺中公園", 24.1), ("臺中公園", 24.101), ("臺中公園", 24.15), ("沒車站", 24.1)])},
                 "routes": [{"name": "1", "stations": ["0", "1"]}, {"name": "2", "stations": ["2", "0"]}, {"name": "1", "stations": ["2"]}, {"name": "3", "stations": ["3"]}]}
        assert [(x["name"], x["buses"], round(x["lat"], 4)) for x in find_stations(poles, " 台中公園")] == [("臺中公園", ["1", "2"], 24.1005), ("臺中公園", ["3"], 24.15), ("臺中公園口", ["1", "2"], 24.2)]
        assert find_stations(poles, "沒車站") == [] and len(find_stations(poles, "公園", limit=1)) == 1
        far = {"stations": {str(i): {"name": n, "lat": 24.1 + i / 100, "lng": 120.6} for i, n in enumerate("甲乙丙丁戊己庚")}, "routes": [{"name": n, "toward": "終點" + n, "stations": [*map(str, s)]} for n, s in
               (("1", [0, 1, 2]), ("2", [0, 2]), ("2", [0, 1, 2]), ("3", [2, 1, 0]), ("4", [0, 3, 4, 5, 6, 1, 2]), ("5", [3, 0, 1, 2]), ("6", [0, 1]))]}
        assert [(x["bus"], x["to"]) for x in direct_buses(far, "1", "甲", "丙")] == [("2", "丙"), ("5", "丙")] and direct_buses(far, "1", "甲", "丙")[0]["toward"] == "終點2"
        # 知識圖譜：下車後走得到店的站也算直達（6 號只到乙站，離店 1.1 公里）
        by_shop = direct_buses(far, "1", "甲", "丙", shop=(24.11, 120.6), meters=1200)
        assert [(x["bus"], x["to"]) for x in by_shop] == [("2", "丙"), ("6", "乙"), ("5", "丙")] and by_shop[1]["walk"] == 0 and round(by_shop[1]["lat"], 4) == 24.11, by_shop
        assert stops_between(net, "88", "車站", "郵局") == ["車站", "郵局"]                          # 沒有這路車：只列上下車站
        assert live(etas, bus="51")["status"] == "沒有即時資料" and live([])["status"] == "沒有即時資料"
        # 兩個人同時查：TDX 呼叫共用同一條隊伍。每分鐘 5 次是總量：前 5 次馬上打，第 6 次等到第 1 次滿一分鐘
        import tdx
        # 只用市區公車（1～999 號，含副、延、區、繞，和綠／黃線、市民小巴、巡迴公車、梨山、自達這些有名字的路線）；公路客運、國道客運（4 位數）、台灣好行不用
        names = ["1", "300", "155副", "900繞", "99延", "綠1", "黃24延", "市民小巴2區間車", "綠美圖會展中心巡迴公車", "梨山1路延", "自達1路", "1617", "9017", "1832A", "台灣好行日月潭線"]
        assert [n for n in names if city_bus(n)] == names[:11]
        ride = lambda *names: {"sections": [{"type": "pedestrian"}, *({"type": "transit", "transport": {"name": n}} for n in names)]}
        assert [city_route(ride("300", "12")), city_route(ride("300", "1617")), city_route({"sections": [{"type": "pedestrian"}]})] == [True, False, True]
        # 使用者輸入搭的公車號碼：用 TDX 的公車 GPS，找離使用者最近、最近 3 分鐘內有回報位置的車
        gps = lambda plate, lat, lng, t="20:05:20", duty=0: {"PlateNumb": plate, "Direction": 0, "DutyStatus": duty, "GPSTime": f"2026-12-15T{t}+08:00", "BusPosition": {"PositionLat": lat, "PositionLon": lng}}
        me, at = (24.1480, 120.6834), datetime(2026, 12, 15, 20, 6)
        found = near_buses([gps("FAR", 24.20, 120.70), gps("NEAR", 24.1481, 120.6835), gps("OLD", 24.1480, 120.6834, "19:50:00"), gps("OFF", 24.1480, 120.6834, duty=2)], me, at)
        assert [(b["plate"], b["meters"] < 50) for b in found] == [("NEAR", True), ("FAR", False)], found
        # 路線名有中文（綠1、105副）：網址要編碼，不然會丟 UnicodeEncodeError
        from unittest import mock
        with mock.patch.object(tdx, "_token", "x"), mock.patch.object(tdx, "_wait_turn"), mock.patch("urllib.request.urlopen") as opened:
            opened.return_value.__enter__.return_value.status = 200
            tdx.call("/basic/v2/Bus/EstimatedTimeOfArrival/City/Taichung/綠1")
        assert "/Taichung/%E7%B6%A01?" in opened.call_args[0][0].full_url, opened.call_args[0][0].full_url
        clock, waits = [100.0], []
        # 推薦在背景查很多家時，永遠留一個名額給正在等畫面的人（追蹤公車）
        t2, w2 = [0.0], []
        busy = tdx.pace(5, 61, now=lambda: t2[0], sleep=w2.append)
        for _ in range(5):
            busy(1)
        busy()
        assert w2 == [0, 0, 0, 0, 61, 0], w2
        turn = tdx.pace(5, 61, now=lambda: clock[0], sleep=waits.append)
        for _ in range(6):
            turn()
        assert waits == [0, 0, 0, 0, 0, 61]
        clock[0] = 500.0                # 閒置很久後不用等
        turn()
        assert waits[-1] == 0
        # 沒有座標、HERE 也找不到的店：不查公車，交通判 U（不猜位置）
        _, maybe_, _, _ = recommend(args2, [{**shop2("NOXY"), "lat": None, "lng": None}], lambda *a: 1 / 0)
        assert maybe_[0]["checks"]["交通"] == (U, "缺座標，查不到公車")
        bare = {"id": "BARE", "name": "只有店名"}   # 抽取資料只留店名、其他都缺：不能壞，條件都判 U
        _, maybe_, _, _ = recommend(args2, [bare], lambda *a: 1 / 0, hits={"BARE": {"score": 0.5, "quote": ""}})
        assert maybe_[0]["checks"]["預算"][0] == U and maybe_[0]["checks"]["交通"][0] == U


if __name__ == "__main__":
    unittest.main()
