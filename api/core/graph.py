"""查詢知識圖譜（由 offline-data/build_graph.py 建）：先查 Neo4j，連不到或還沒匯入才讀 offline-data 的 JSON。

店家資料（評論、價格、營業時間、座標）與公車路網都在圖譜裡，以出發地為起點一次取回。

Neo4j 用雲端的 AuraDB Free，本機與線上連同一個；連線資訊在 .env 的 NEO4J_URI、NEO4J_USERNAME、NEO4J_PASSWORD。
圖譜只說路網上連得到，不代表當下有車：班次、即時到站仍要查 TDX（DESIGN §6）。
"""
import functools
import json
import math
from collections import defaultdict
from pathlib import Path

from proto import GROUPS, distance_m
from settings import MissingKey, secret, setting

FILE = Path(__file__).parents[2] / "offline-data" / "knowledge_graph.json"


# 店的屬性只能是單純的值：巢狀的欄位存成 JSON 字串
OLD_STANCE = {"支持": "正面", "反證": "反面"}   # 還沒重新匯入的圖譜用的是舊名稱
NESTED = ("hours", "opening_hours", "sources", "branches")

AROUND = """
MATCH (:`匯入完成`)
OPTIONAL MATCH (s:`站`) WHERE point.distance(s.pos, point({latitude: $lat, longitude: $lng})) <= $meters
OPTIONAL MATCH (s)-[up:`停靠`]->(r:`路線`)<-[down:`停靠`]-(:`站`)<-[:`鄰近`]-(near:`店`)
WHERE up.seq < down.seq
WITH near.id AS shop, r.name AS route, min(down.seq - up.seq) AS stops
ORDER BY stops
WITH collect({shop: shop, route: route}) AS rides
MATCH (shop:`店`)
OPTIONAL MATCH (shop)-[:`提及`]->(f:`片段`)
WITH rides, shop, f ORDER BY shop.order, f.order
WITH rides, shop, collect(f {.stance, .raw, .tidy}) AS frags
RETURN shop {.*} AS shop, frags, [x IN rides WHERE x.shop = shop.id | x.route] AS routes
ORDER BY shop.order
"""   # 出發地走得到的站 → 搭公車 → 下車走得到的店；再取回全部的店與評論（直達的附上路線，要轉車的路線是空的）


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


def around(origin):
    """以出發地為起點查 Neo4j → ("Neo4j", 店家清單, {店家編號: [直達路線, ...]})，坐最少站的在前。
    沒設定、連不到或還沒匯入完都回 None，由呼叫的人改讀 JSON。"""
    try:
        rows = driver().execute_query(AROUND, parameters_={"lat": origin[0], "lng": origin[1], "meters": max_walk_m()}).records
    except MissingKey:   # 沒設定 Neo4j（CI、離線）
        return None
    except Exception as e:   # Aura 閒置暫停、斷網、帳密錯：不能因此整個推薦失敗
        print(f"Neo4j 查不到，改用 JSON：{type(e).__name__}")
        return None
    if not rows:
        return None
    shops = [read_shop(row["shop"], row["frags"]) for row in rows]
    return "Neo4j", shops, {shop["id"]: row["routes"] for shop, row in zip(shops, rows) if row["routes"]}


def shop_props(shop, order):
    """店家資料 → 圖譜「店」節點的屬性；評論另存成片段節點。"""
    plain = {k: v for k, v in shop.items() if k not in ("id", *GROUPS.values(), *(k + "_tidy" for k in GROUPS.values()))}
    return {"order": order, **{k: json.dumps(v, ensure_ascii=False) if k in NESTED and v is not None else v for k, v in plain.items()}}


def read_shop(props, frags):
    """shop_props 的反向：「店」節點與它的片段 → 和 restaurants.json 相同的一筆。"""
    shop = {k: json.loads(v) if k in NESTED and isinstance(v, str) else v for k, v in props.items() if k not in ("order", "pos", "kind")}
    shop["id"] = shop["id"].removeprefix("店:")
    for stance, key in GROUPS.items():
        mine = [f for f in frags if OLD_STANCE.get(f["stance"], f["stance"]) == stance]
        shop[key] = [f["raw"] for f in mine]
        if any(f.get("tidy") for f in mine):
            shop[key + "_tidy"] = [f.get("tidy") for f in mine]
    return shop


def rides_backup(origin):
    """Neo4j 用不了時，從 knowledge_graph.json 算坐一班公車就到的店。"""
    graph = load()
    found = one_ride(graph, origin) if graph else {}
    return {shop.removeprefix("店:"): [x["route"] for x in xs] for shop, xs in found.items()}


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
