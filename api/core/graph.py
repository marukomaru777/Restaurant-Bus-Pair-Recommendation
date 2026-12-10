"""查詢知識圖譜（由 offline-data/build_graph.py 建）：先查 Neo4j，連不到或還沒匯入才讀 offline-data/knowledge_graph.json。

Neo4j 用雲端的 AuraDB Free，本機與線上連同一個；連線資訊在 .env 的 NEO4J_URI、NEO4J_USERNAME、NEO4J_PASSWORD。
圖譜只說路網上連得到，不代表當下有車：班次、即時到站仍要查 TDX（DESIGN §6）。
"""
import functools
import json
import math
from collections import defaultdict
from pathlib import Path

from proto import distance_m
from settings import MissingKey, secret, setting

FILE = Path(__file__).parents[2] / "offline-data" / "knowledge_graph.json"


DIRECT_BUS = """
MATCH (s:`站`) WHERE point.distance(s.pos, point({latitude: $lat, longitude: $lng})) <= $meters
MATCH (s)-[up:`停靠`]->(r:`路線`)<-[down:`停靠`]-(:`站`)<-[:`鄰近`]-(shop:`店`)
WHERE up.seq < down.seq
WITH shop.id AS shop, r.name AS route, min(down.seq - up.seq) AS stops
ORDER BY stops
RETURN shop, collect(route) AS routes
"""   # 走得到的站上車 → 同一條路線往後坐 → 下車走得到的店


@functools.lru_cache(maxsize=1)
def driver():
    """Neo4j 連線，建一次就留著。連不到要快點放棄改用備援，不讓使用者等。"""
    from neo4j import GraphDatabase   # 延後載入：沒用到 Neo4j 時不需要
    return GraphDatabase.driver(secret("NEO4J_URI"), auth=(secret("NEO4J_USERNAME"), secret("NEO4J_PASSWORD")),
                                connection_timeout=5, connection_acquisition_timeout=8, max_transaction_retry_time=3)


@functools.lru_cache(maxsize=1)
def load():
    """讀一次就留著；重建圖譜後要重開後端。沒建過回 None。"""
    return json.loads(FILE.read_text(encoding="utf-8")) if FILE.exists() else None


def direct_buses(origin):
    """從 origin 坐一班公車就到的店 → (資料來源, {店家編號: [路線, ...]})，坐最少站的在前。"""
    source, rides = "Neo4j", {}
    try:
        rows = driver().execute_query(DIRECT_BUS, parameters_={"lat": origin[0], "lng": origin[1], "meters": max_walk_m()}).records
        rides = {row["shop"]: row["routes"] for row in rows}
    except MissingKey:
        pass   # 沒設定 Neo4j（CI、離線）
    except Exception as e:   # Aura 閒置暫停、斷網、帳密錯：挑店只是參考資訊，不能因此整個推薦失敗
        print(f"Neo4j 查不到，改用 JSON：{type(e).__name__}")
    if not rides:
        source, graph = "JSON 備援", load()
        found = one_ride(graph, origin) if graph else {}
        rides = {shop: [x["route"] for x in xs] for shop, xs in found.items()}
    return source, {shop.removeprefix("店:"): routes for shop, routes in rides.items()}


def nearby(point, grid, limit_m):
    """limit_m 公尺內的 (站牌編號, 距離)；grid 以 0.01 度（約 1 公里）分格，只比周圍九格。"""
    row, col = cell(point)
    for key in ((row + i, col + j) for i in (-1, 0, 1) for j in (-1, 0, 1)):
        for sid, p in grid.get(key, ()):
            if (d := distance_m(point, p)) <= limit_m:
                yield sid, round(d)


def cell(point):
    return math.floor(point[0] * 100), math.floor(point[1] * 100)


def grid_of(stations):
    grid = defaultdict(list)
    for sid, p in stations.items():
        grid[cell(p)].append((sid, p))
    return grid


def max_walk_m():
    return setting("defaults", "walk_min") * setting("graph", "walk_m_per_min") / setting("graph", "detour")


def one_ride(graph, origin):
    """從 origin 走得到的站上車、坐一班車、下車走得到的店 → {店: [{route, board, alight, stops}]}，每條路線只留坐最少站的。"""
    nodes = {n["id"]: n for n in graph["nodes"]}
    points = {n["id"]: (n["lat"], n["lng"]) for n in graph["nodes"] if n["kind"] == "站"}
    calls = defaultdict(list)   # 路線 → [(第幾站, 站牌)]
    shops = defaultdict(list)   # 站牌 → 走得到的店
    for e in graph["edges"]:
        if e["rel"] == "停靠":
            calls[e["to"]].append((e["seq"], e["from"]))
        elif e["rel"] == "鄰近":
            shops[e["to"]].append(e["from"])
    starts = {sid for sid, _ in nearby(origin, grid_of(points), max_walk_m())}
    best = {}
    for rid, stops in calls.items():
        for board, a in stops:
            if a not in starts:
                continue
            for alight, b in stops:
                for shop in shops[b] if alight > board else ():
                    ride = {"route": nodes[rid]["name"], "toward": nodes[rid]["toward"], "board": nodes[a]["name"],
                            "alight": nodes[b]["name"], "stops": alight - board}
                    old = best.get((shop, ride["route"]))
                    if not old or ride["stops"] < old["stops"]:
                        best[shop, ride["route"]] = ride
    out = defaultdict(list)
    for (shop, _), ride in sorted(best.items(), key=lambda kv: kv[1]["stops"]):
        out[shop].append(ride)
    return dict(out)
