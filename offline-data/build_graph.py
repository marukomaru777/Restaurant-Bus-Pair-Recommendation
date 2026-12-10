"""建知識圖譜：餐廳與評論（restaurants.json）＋臺中公車路網（TDX）→ knowledge_graph.json。

    python offline-data/build_graph.py                        # 用已下載的路網重建圖譜
    python offline-data/build_graph.py --refresh              # 先從 TDX 重新下載路網（兩次呼叫，要金鑰）
    python offline-data/build_graph.py --neo4j                # 重建後匯入 Neo4j（先清掉上次匯入的；連線資訊在 .env）
    python offline-data/build_graph.py --from 24.1213,120.6793   # 從這裡坐一班公車就到的店

節點：店、評論片段、面向、情境、料理、影片、站牌、路線（同一路線的兩個方向各一個）。
關係：店 -提及-> 片段 -面向／支持／反對／中立-> 面向、情境；片段 -來自-> 影片；店 -出現於-> 影片；店 -料理-> 料理；
      店 -鄰近-> 站牌；站牌 -停靠-> 路線（第幾站）；站牌 -可轉乘- 站牌（只存一次，兩個方向都算）。
圖譜只說「路網上連得到」，不代表當下有車：班次、即時到站仍要查 TDX（DESIGN §6）。
"""
import argparse
import json
import math
import sys
from collections import defaultdict
from pathlib import Path

DATA = Path(__file__).parent
ROOT = DATA.parent
sys.path[:0] = [str(ROOT / "api"), str(ROOT / "api" / "core"), str(ROOT / "api" / "tdx")]
from agent import evidence  # noqa: E402
from graph import FILE as GRAPH, driver, grid_of, max_walk_m, nearby, one_ride, shop_props  # noqa: E402
from proto import GROUPS, usable_reviews  # noqa: E402
from settings import setting  # noqa: E402

RESTAURANTS = DATA / "restaurants.json"
NETWORK = DATA / "bus_network.json"
SAYS = {"正面": "支持", "反面": "反對", "中立": "中立"}   # 片段的立場 → 和情境的關係
CITY_CODE = "TXG"   # 臺中市

# 語料沒有料理欄位：用關鍵字比對店名與評論，關係上記 basis（店名／評論）。ponytail: 不夠準再改用抽取流程產生
CUISINES = {
    "火鍋": ["火鍋", "麻辣鍋", "涮"], "燒肉": ["燒肉"], "牛排": ["牛排"], "日式": ["壽司", "日本料理", "牛丼"], "咖哩": ["咖哩"],
    "牛肉麵": ["牛肉麵"], "麵食": ["麵店", "麵食", "炒麵", "手打麵", "擀麵", "陽春麵"], "飯食": ["肉飯", "排骨飯", "油飯", "袋飯"],
    "水餃湯包": ["水餃", "湯包", "水煎包"], "肉圓": ["肉圓", "肉員"], "臭豆腐": ["臭豆腐"], "滷味": ["滷味", "鴨頭"], "鵝肉": ["鵝肉", "燒鵝", "鵝城"],
    "炸物": ["雞排", "炸雞", "鹽酥雞", "天婦羅"], "豆花": ["豆花"], "冰品": ["冰品", "剉冰", "冰淇淋", "點頭冰", "豐仁冰"],
    "甜點": ["蛋糕", "鬆餅", "可麗餅", "洋菓子", "太陽餅", "蛋捲", "地瓜球"], "飲料": ["紅茶", "青草茶", "奶茶", "水果牛乳", "甘蔗牛奶"],
    "咖啡": ["咖啡", "coffee"], "早餐": ["早餐", "早午餐"], "素食": ["素食", "素麵食"],
}


# ---------- 公車路網 ----------
def bus_network(city, intercity):
    """TDX StopOfRoute → {"stations": {編號: {name, lat, lng}}, "routes": [...]}；公路客運只留在臺中市內停兩站以上的。"""
    stations, routes, variants = {}, [], defaultdict(list)
    for kind, lines in (("市區公車", city), ("公路客運", intercity)):
        for x in lines:
            stops = [s for s in sorted(x["Stops"], key=lambda s: s["StopSequence"]) if s.get("LocationCityCode") == CITY_CODE]
            if len(stops) < 2:
                continue
            ids = []
            for s in stops:
                sid = f"{s['StopUID'][:3]}:{s['StationID']}"   # 市區與公路客運各編各的號
                stations[sid] = {"name": s["StopName"]["Zh_tw"], "lat": round(s["StopPosition"]["PositionLat"], 6),
                                 "lng": round(s["StopPosition"]["PositionLon"], 6)}
                ids.append(sid)
            rid = f"{x['SubRouteUID']}:{x['Direction']}"
            if ids in variants[rid]:
                continue   # 同一路線同方向、站序也一樣：TDX 重複列
            variants[rid].append(ids)
            routes.append({"id": rid if len(variants[rid]) == 1 else f"{rid}#{len(variants[rid])}", "name": x["SubRouteName"]["Zh_tw"], "kind": kind,
                           "toward": stops[-1]["StopName"]["Zh_tw"], "stations": ids})
    return {"updated": max((x.get("UpdateTime", "") for x in [*city, *intercity]), default=""), "stations": stations, "routes": routes}


def download():
    import tdx
    out = []
    for path in ("/basic/v2/Bus/StopOfRoute/City/Taichung", "/basic/v2/Bus/StopOfRoute/InterCity"):
        status, text = tdx.call(path)
        if status != 200:
            raise RuntimeError(f"TDX {path} HTTP {status}")
        out.append(json.loads(text))
    return bus_network(*out)


# ---------- 建圖 ----------
def walk_min(meters):
    """直線距離估步行分鐘（無條件進位）。"""
    return math.ceil(meters * setting("graph", "detour") / setting("graph", "walk_m_per_min"))


def cuisines(shop):
    """(料理, 依據)：店名有的優先，其次支持的評論。"""
    reviews = " ".join(usable_reviews(shop))
    for name, words in CUISINES.items():
        if any(w in shop["name"].lower() for w in words):
            yield name, "店名"
        elif any(w in reviews for w in words):
            yield name, "評論"


def build(restaurants, network):
    nodes, edges = {}, []

    def node(kind, key, **attrs):
        return nodes.setdefault(f"{kind}:{key}", {"id": f"{kind}:{key}", "kind": kind, **attrs})["id"]

    def edge(start, rel, end, **attrs):
        edges.append({"from": start, "rel": rel, "to": end, **attrs})

    points = {}
    for sid, s in network["stations"].items():
        points[node("站", sid, **s)] = (s["lat"], s["lng"])
    serving = defaultdict(set)   # 站牌 → 停靠的路線
    for r in network["routes"]:
        rid = node("路線", r["id"], name=r["name"], toward=r["toward"], type=r["kind"])
        for seq, sid in enumerate(r["stations"], 1):
            edge(f"站:{sid}", "停靠", rid, seq=seq)
            serving[f"站:{sid}"].add(rid)
    grid = grid_of(points)
    for a, p in points.items():
        for b, meters in nearby(p, grid, setting("graph", "transfer_m")):
            if a < b and serving[a] - serving[b] and serving[b] - serving[a]:   # 兩邊要各有對方沒有的路線，轉過去才有意義
                edge(a, "可轉乘", b, meters=meters, walk_min=walk_min(meters))

    for order, shop in enumerate(restaurants):
        rid = node("店", shop["id"], **shop_props(shop, order))
        tidy = [t for k in GROUPS.values() for t in shop.get(k + "_tidy", [None] * len(shop.get(k, [])))]
        raw = [t for k in GROUPS.values() for t in shop.get(k, [])]
        for x in shop.get("sources", []):
            edge(rid, "出現於", node("影片", x["video"], published_at=x.get("published_at")))
        for i, frag in enumerate(evidence(shop), 1):
            fid = node("片段", f"{shop['id']}#{i}", text=frag["text"], stance=frag["stance"],
                       raw=raw[i - 1], tidy=tidy[i - 1] if i <= len(tidy) else None, order=i)
            edge(rid, "提及", fid)
            if frag["aspect"]:
                edge(fid, "面向", node("面向", frag["aspect"], name=frag["aspect"]))
            for tag in frag["tags"]:
                name = tag.removesuffix("（推論）")
                edge(fid, SAYS[frag["stance"]], node("情境", name, name=name), inferred=name != tag)
            for video in frag["sources"]:
                edge(fid, "來自", node("影片", video))
        for name, basis in cuisines(shop):
            edge(rid, "料理", node("料理", name, name=name), basis=basis)
        if shop.get("lat") is not None and not shop.get("closed"):   # 停業的店留在圖譜，但坐公車到不了
            for sid, meters in nearby((shop["lat"], shop["lng"]), grid, max_walk_m()):
                edge(rid, "鄰近", sid, meters=meters, walk_min=walk_min(meters))
    return {"bus_updated": network["updated"], "nodes": list(nodes.values()), "edges": edges}


# ---------- 匯入 Neo4j ----------
def upload(graph, db, batch=1000):
    """整份圖重新匯入：只刪這支程式建的種類（站、路線、店…），再分批寫進去。"""
    nodes, edges, kind_of = defaultdict(list), defaultdict(list), {}
    for n in graph["nodes"]:
        kind_of[n["id"]] = n["kind"]
        nodes[n["kind"]].append({k: v for k, v in n.items() if k != "kind"})
    for e in graph["edges"]:
        edges[kind_of[e["from"]], e["rel"], kind_of[e["to"]]].append(
            {"from": e["from"], "to": e["to"], "props": {k: v for k, v in e.items() if k not in ("from", "rel", "to")}})

    db.execute_query("MATCH (n:`匯入完成`) DELETE n")   # 匯入途中讀到的不完整，後端看到沒有這個標記就改讀 JSON
    wipe = "MATCH (n) WHERE any(x IN labels(n) WHERE x IN $kinds) WITH n LIMIT 1000 DETACH DELETE n RETURN count(*) AS n"
    while db.execute_query(wipe, parameters_={"kinds": list(nodes)}).records[0]["n"]:
        pass
    for kind in nodes:
        db.execute_query(f"CREATE CONSTRAINT IF NOT EXISTS FOR (n:`{kind}`) REQUIRE n.id IS UNIQUE")
    db.execute_query("CREATE POINT INDEX IF NOT EXISTS FOR (n:`站`) ON (n.pos)")

    def send(cypher, rows):
        for i in range(0, len(rows), batch):
            db.execute_query("UNWIND $rows AS row\n" + cypher, parameters_={"rows": rows[i:i + batch]})
    for kind, rows in nodes.items():
        send(f"CREATE (n:`{kind}`) SET n = row, "
             "n.pos = CASE WHEN row.lat IS NULL THEN null ELSE point({latitude: row.lat, longitude: row.lng}) END", rows)
    for (a, rel, b), rows in edges.items():
        send(f"MATCH (a:`{a}` {{id: row.from}}) MATCH (b:`{b}` {{id: row.to}}) CREATE (a)-[r:`{rel}`]->(b) SET r = row.props", rows)
    db.execute_query("MERGE (:`匯入完成` {id: 1})")


def save(path, data, lists=()):
    """lists 裡的欄位一行一筆，改動時 git diff 才看得懂。"""
    parts = []
    for k, v in data.items():
        dump = lambda x: json.dumps(x, ensure_ascii=False, separators=(",", ":"))
        parts.append(f"{dump(k)}:" + ("[\n" + ",\n".join(map(dump, v)) + "\n]" if k in lists else dump(v)))
    path.write_text("{" + ",\n".join(parts) + "}\n", encoding="utf-8")


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--refresh", action="store_true", help="先從 TDX 重新下載公車路網")
    p.add_argument("--from", dest="origin", help="緯度,經度：列出坐一班公車就到的店")
    p.add_argument("--neo4j", action="store_true", help="重建後匯入 Neo4j")
    args = p.parse_args()
    if args.origin:
        graph = json.loads(GRAPH.read_text(encoding="utf-8"))
        names = {n["id"]: n.get("name") for n in graph["nodes"]}
        found = one_ride(graph, tuple(map(float, args.origin.split(","))))
        print(f"坐一班公車就到的店：{len(found)} 家")
        for shop, rides in found.items():
            print(f"- {names[shop]}：" + "、".join(f"{x['route']}（{x['board']}→{x['alight']}，{x['stops']} 站）" for x in rides[:3]))
        return
    if args.refresh or not NETWORK.exists():
        save(NETWORK, download(), lists=("routes",))
    restaurants = json.loads(RESTAURANTS.read_text(encoding="utf-8"))["restaurants"]
    graph = build(restaurants, json.loads(NETWORK.read_text(encoding="utf-8")))
    save(GRAPH, graph, lists=("nodes", "edges"))
    for key, field in (("nodes", "kind"), ("edges", "rel")):
        count = defaultdict(int)
        for x in graph[key]:
            count[x[field]] += 1
        print(key, sum(count.values()), dict(count))
    if args.neo4j:
        upload(graph, driver())
        rows = driver().execute_query("RETURN COUNT { () } AS nodes, COUNT { ()-->() } AS edges").records
        print("Neo4j 裡現在有", dict(rows[0]))
        driver().close()


if __name__ == "__main__":
    main()
