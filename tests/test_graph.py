"""知識圖譜：公車路網整理、建圖、坐一班車能到的店。不呼叫 TDX。"""
import unittest

from paths import ROOT

import sys
sys.path.insert(0, str(ROOT / "offline-data"))
from build_graph import build, bus_network  # noqa: E402
from graph import one_ride  # noqa: E402


def stop(uid, station, name, lat, seq, city="TXG"):
    return {"StopUID": uid, "StationID": station, "StopName": {"Zh_tw": name}, "StopSequence": seq,
            "StopPosition": {"PositionLat": lat, "PositionLon": 120.68}, "LocationCityCode": city}


def line(uid, name, stops, direction=0):
    return {"SubRouteUID": uid, "SubRouteName": {"Zh_tw": name}, "Direction": direction, "Stops": stops, "UpdateTime": "2026-12-10T15:03:38+08:00"}


# 甲 24.100 → 乙 24.110 → 丙 24.120（1 路）；丙旁邊 100 公尺的丁（2 路）→ 戊 24.140；臺中市外的站不收
CITY = [line("TXG1", "1", [stop("TXG11", "1", "甲", 24.100, 1), stop("TXG12", "2", "乙", 24.110, 2), stop("TXG13", "3", "丙", 24.120, 3)]),
        line("TXG2", "2", [stop("TXG21", "4", "丁", 24.1209, 1), stop("TXG22", "5", "戊", 24.140, 2)])]
INTERCITY = [line("THB9", "9", [stop("THB91", "1", "甲", 24.100, 1), stop("THB92", "8", "彰化", 24.0, 2, "CHA"), stop("THB93", "9", "己", 24.160, 3)]),
             line("THB8", "8", [stop("THB81", "1", "甲", 24.100, 1), stop("THB82", "8", "彰化", 24.0, 2, "CHA")])]
SHOPS = [{"id": "R1", "name": "好吃火鍋", "lat": 24.1205, "lng": 120.68, "reviews": ["【用餐氛圍｜約會、情侶（推論）】氣氛很好"],
          "counter": ["【CP 值】有點貴"], "neutral": ["【服務品質｜聚餐】要先訂位"], "sources": [{"video": "v1"}]},
         {"id": "R2", "name": "遠的店", "lat": 24.1405, "lng": 120.68, "reviews": ["【料理風味】臭豆腐很香"], "counter": [], "sources": [{"video": "v1"}, {"video": "v2"}]},
         {"id": "R3", "name": "沒座標", "lat": None, "lng": None, "reviews": [], "counter": [], "sources": []},
         {"id": "R4", "name": "停業的店", "lat": 24.1205, "lng": 120.68, "reviews": [], "counter": [], "sources": [], "closed": "已歇業"}]
# 真實資料有的其他欄位：巢狀的、整理過的評論
SHOPS[0].update(price=[100, 300], aliases=["好吃"], closed_weekdays=[0], opening_hours=[{"start": "T110000", "duration": "PT10H", "recurrence": "FREQ:DAILY"}],
                reviews_tidy=["氣氛佳"], counter_tidy=["偏貴"], neutral_tidy=["要訂位"])


class GraphTest(unittest.TestCase):
    def setUp(self):
        self.graph = build(SHOPS, bus_network(CITY, INTERCITY))

    def edges(self, rel, start=None):
        return [e for e in self.graph["edges"] if e["rel"] == rel and start in (None, e["from"])]

    def test_network_keeps_only_taichung(self):
        net = bus_network(CITY, INTERCITY)
        assert {r["name"] for r in net["routes"]} == {"1", "2", "9"}   # 8 路在臺中只有一站，坐不了
        assert "彰化" not in {s["name"] for s in net["stations"].values()}
        # 站位編號要帶業者前綴：市區 1 號站與公路客運 1 號站不是同一個
        assert {"TXG:1", "THB:1"} <= set(net["stations"])

    def test_same_route_listed_twice(self):
        # TDX 同一路線同方向會列好幾筆：站序一樣的只留一筆，不一樣的要分開，站序混在一起會生出不存在的搭法
        again = line("TXG1", "1", [stop("TXG11", "1", "甲", 24.100, 1), stop("TXG15", "7", "庚", 24.130, 2)])
        routes = bus_network([CITY[0], CITY[0], again], [])["routes"]
        assert [(r["id"], len(r["stations"])) for r in routes] == [("TXG1:0", 3), ("TXG1:0#2", 2)]

    def test_every_edge_connects_existing_nodes(self):
        ids = [n["id"] for n in self.graph["nodes"]]
        assert len(ids) == len(set(ids))
        assert all(e["from"] in ids and e["to"] in ids for e in self.graph["edges"])

    def test_restaurant_evidence(self):
        frags = {e["to"] for e in self.edges("提及", "店:R1")}
        assert len(frags) == 3
        assert [e["to"] for f in frags for e in self.edges("中立", f)] == ["情境:聚餐"]
        tags = {(e["to"], e["inferred"]) for f in frags for e in self.edges("支持", f)}
        assert tags == {("情境:約會", False), ("情境:情侶", True)}   # 推論的要標出來
        assert [e["to"] for f in frags for e in self.edges("來自", f)] == ["影片:v1"] * 3
        assert not [e for f in self.edges("提及", "店:R2") for e in self.edges("來自", f["to"])]   # 兩支影片分不出是哪支，不猜
        cuisine = {(e["from"], e["to"], e["basis"]) for e in self.edges("料理")}
        assert cuisine == {("店:R1", "料理:火鍋", "店名"), ("店:R2", "料理:臭豆腐", "評論")}

    def test_restaurant_near_station(self):
        near = {e["to"]: e for e in self.edges("鄰近", "店:R1")}
        assert set(near) == {"站:TXG:3", "站:TXG:4"} and near["站:TXG:3"]["walk_min"] == 1   # 56 公尺
        assert not self.edges("鄰近", "店:R3") and not self.edges("鄰近", "店:R4")   # 沒座標、停業

    def test_transfer_between_nearby_stations(self):
        pairs = {frozenset((e["from"], e["to"])) for e in self.edges("可轉乘")}
        assert pairs == {frozenset(("站:TXG:3", "站:TXG:4")), frozenset(("站:TXG:1", "站:THB:1"))}

    def test_around_reads_shops_from_neo4j(self):
        import graph
        from unittest import mock

        def ask(driver):
            with mock.patch.object(graph, "driver", driver):
                return graph.around((24.100, 120.68))
        # Neo4j 回傳的樣子：屬性沒有 null，片段照順序；pos 是空間型別，用不到
        frags = {n["id"]: n for n in self.graph["nodes"] if n["kind"] == "片段"}
        rows = [{"shop": {**{k: v for k, v in n.items() if v is not None and k != "kind"}, "pos": object()},
                 "frags": [frags[e["to"]] for e in self.edges("提及", n["id"])], "routes": ["9"] if n["id"] == "店:R2" else []}
                for n in self.graph["nodes"] if n["kind"] == "店"]
        neo = mock.Mock()
        neo.return_value.execute_query.return_value.records = rows
        source, shops, rides = ask(neo)
        bare = lambda xs: [{k: v for k, v in x.items() if v is not None} for x in xs]
        assert source == "Neo4j" and rides == {"R2": ["9"]}
        assert bare(shops) == bare([{"neutral": [], **x} for x in SHOPS])   # 店家資料一欄不漏，停業的也在，順序相同
        cypher, params = neo.return_value.execute_query.call_args
        assert params["parameters_"]["lat"] == 24.100 and "鄰近" in cypher[0] and "匯入完成" in cypher[0]

        neo.return_value.execute_query.return_value.records = []
        assert ask(neo) is None                                              # 還沒匯入，或正在匯入
        assert ask(mock.Mock(side_effect=graph.MissingKey("沒設定"))) is None   # 沒填連線資訊（CI、離線）
        assert ask(mock.Mock(side_effect=OSError("暫停中"))) is None            # Aura 閒置暫停

    def test_rides_backup(self):
        import graph
        from unittest import mock
        with mock.patch.object(graph, "load", lambda: self.graph):
            assert graph.rides_backup((24.100, 120.68)) == {"R1": ["1"]}
        with mock.patch.object(graph, "load", lambda: None):   # 連備援都沒有：當作不知道，照常推薦
            assert graph.rides_backup((24.100, 120.68)) == {}

    def test_upload_to_neo4j(self):
        import build_graph
        from unittest import mock
        driver, sent = mock.Mock(), []

        def run(cypher, parameters_=None, **_):
            sent.append((cypher, parameters_ or {}))
            return mock.Mock(records=[{"n": 0}])
        driver.execute_query = run
        build_graph.upload(self.graph, driver)
        made = [(c, p) for c, p in sent if "CREATE (" in c]
        assert sum(len(p["rows"]) for _, p in made) == len(self.graph["nodes"]) + len(self.graph["edges"])   # 一筆不漏
        assert [c for c, _ in sent].index(made[0][0]) > next(i for i, (c, _) in enumerate(sent) if "DELETE" in c)   # 先清掉舊的
        marks = [i for i, (c, _) in enumerate(sent) if "匯入完成" in c]
        assert "DELETE" in sent[marks[0]][0] and marks[0] == 0 and marks[-1] == len(sent) - 1   # 匯入中讀到一半的資料不能用
        rides = next(p["rows"] for c, p in made if "`停靠`" in c)
        assert {"from": "站:TXG:1", "to": "路線:TXG1:0", "props": {"seq": 1}} in rides

    def test_one_ride(self):
        found = one_ride(self.graph, (24.100, 120.68))
        assert {k: [x["route"] for x in v] for k, v in found.items()} == {"店:R1": ["1"]}   # R2 要轉車
        assert found["店:R1"][0]["board"] == "甲" and found["店:R1"][0]["alight"] == "丙"
        assert one_ride(self.graph, (24.120, 120.68)) == {"店:R2": one_ride(self.graph, (24.1209, 120.68))["店:R2"]}   # 1 路坐不回頭


if __name__ == "__main__":
    unittest.main()
