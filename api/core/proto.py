"""最小原型：情境召回 → TDX 公車方案 → 時間線 → T／F／U 查核 → 排序。

用法（在 api/core/ 底下執行；金鑰放 repo 根目錄 .env，預設值在 config.toml）：
    python proto.py --context 慶生 --budget 600 --dine-at 2026-11-20T19:00 --origin 24.1372,120.6869
    python proto.py ... --offline        # 不呼叫 TDX，用 api/tdx/samples 的回應樣本跑流程

ponytail: 這裡跳過 LLM 解析（需求直接用參數給；API 的 /parse 有）與圖譜；接上後查核與排序邏輯不用改。
"""
import argparse
import json
import math
import os
import re
import sys
from datetime import datetime, timedelta
from pathlib import Path

HERE = Path(__file__).parent
TDX_DIR = HERE.parent / "tdx"
sys.path[:0] = [str(HERE.parent), str(TDX_DIR)]
from settings import setting  # noqa: E402
from retrieve import retrieve  # noqa: E402

T, F, U = "T", "F", "U"


# ---------- 1. 情境召回：retrieve.py（bigram／bm25／vector／hybrid，config.toml [retrieval]）----------


# ---------- 2. 公車方案 ----------
def in_time(ask, dine, now=None):
    """ask(抵達時間) → 方案。TDX 指定抵達時間仍會混進遲到的班次；沒有一條來得及（含緩衝）就提早一點再問一次。"""
    routes = ask(dine)
    limit = dine + timedelta(minutes=setting("defaults", "late_max_min"))
    fits = lambda r: datetime.fromisoformat(r["end_time"]).replace(second=0) <= limit and datetime.fromisoformat(r["start_time"]) >= (now or datetime.now())
    if isinstance(routes, int) or not routes or any(map(fits, routes)):
        return routes
    earlier = ask(dine - timedelta(minutes=setting("tdx", "retry_earlier_min")))
    return routes if isinstance(earlier, int) or not earlier else earlier


def without_waiting(route):
    """TDX 把轉乘的等車寫成獨立的 waiting 段。拿掉它，候車就是前後兩段之間的空檔，和查核、畫面的算法一致。"""
    return {**route, "sections": [s for s in route["sections"] if s["type"] != "waiting"]}


def city_bus(name):
    """臺中市區公車才用（1～999 號、幹線，和綠／黃線、市民小巴這類有名字的路線）；公路客運、國道客運（4 位數）、台灣好行都不用。"""
    return re.match(r"\d{4}", name) is None and "台灣好行" not in name


def city_route(route):
    """這個方案搭的每一班車都是市區公車。"""
    return all(city_bus(s["transport"]["name"]) for s in route["sections"] if s["type"] == "transit")


def plans_online(origin, r, when, walk_min, top=5, by="arrival"):
    """TDX 公車方案。by="arrival"：when 是要到的時間（訂位時間），往回推出發；by="depart"：when 是出發時間。"""
    import tdx  # 延後載入：offline 不需要金鑰
    if by == "depart":
        when = max(when, datetime.now() + timedelta(minutes=1))   # agent 挑店要幾分鐘，輪到查時可能已過；TDX 不收過去的時間

    def ask(at, by):
        status, text = tdx.call("/maas/routing", origin=origin, destination=f"{r['lat']},{r['lng']}",
                                gc="1.0", top=str(top), transit="5", **{by: at.strftime("%Y-%m-%dT%H:%M:%S")},
                                first_mile_mode="0", first_mile_time=str(walk_min),
                                last_mile_mode="0", last_mile_time=str(walk_min))
        if status != 200:
            return status  # 工具失敗 → 交通條件 U（429 通常是同一把金鑰同時有人在跑）
        return [without_waiting(r) for r in json.loads(text).get("data", {}).get("routes", []) if city_route(r)]
    return search_routes(ask, origin, r, when, walk_min, by)


def search_routes(ask, origin, shop, when, walk_min, by, now=None):
    """ask(時間, by) → 方案。查不到路線時，走路就到的直接走；走不到的換個時間再查一次（TDX 對那個時間附近沒車的查詢會回 404）。"""
    routes = in_time(lambda at: ask(at, by), when, now) if by == "arrival" else ask(when, by)
    if routes not in (404, []):
        return routes
    if walk := walk_route(origin, shop, when, walk_min, by):
        return [walk]
    gap = timedelta(minutes=setting("tdx", "retry_depart_min"))
    again = ask(max(when - gap, (now or datetime.now()) + timedelta(minutes=1)) if by == "arrival" else when + gap, "depart")
    return routes if isinstance(again, int) or not again else again


def walk_route(origin, shop, when, walk_min, by):
    """走路就到的店：組成和 TDX 同格式的全程步行路線；太遠回 None。時間用直線距離估。"""
    at = tuple(float(x) for x in origin.split(","))
    meters = distance_m(at, (shop["lat"], shop["lng"]))
    minutes = max(1, math.ceil(meters / setting("defaults", "walk_m_per_min")))
    if minutes > walk_min:
        return None
    start = when if by == "depart" else when - timedelta(minutes=5 + minutes)
    place = lambda time, lat, lng: {"time": time.isoformat(), "place": {"type": "place", "location": {"lat": lat, "lng": lng}}}
    end = start + timedelta(minutes=minutes)
    return {"start_time": start.isoformat(), "end_time": end.isoformat(), "travel_time": minutes * 60, "transfers": 0, "total_price": 0,
            "sections": [{"type": "pedestrian", "travelSummary": {"duration": minutes * 60, "length": meters},
                          "departure": place(start, *at), "arrival": place(end, shop["lat"], shop["lng"])}]}


def plans_offline(origin, r, when, walk_min, by="arrival"):
    """用實測樣本，平移成訂位時間前 5 分鐘到（by="depart" 則是 when 出發），只為了讓流程能離線跑。"""
    routes = json.loads((TDX_DIR / "samples" / "trip_walk_gc0.json").read_text(encoding="utf-8"))["data"]["routes"]
    out = []
    for route in routes:
        shift = (when - datetime.fromisoformat(route["start_time"]) if by == "depart"
                 else when - timedelta(minutes=5) - datetime.fromisoformat(route["end_time"]))
        mv = lambda t: (datetime.fromisoformat(t) + shift).isoformat()
        rr = json.loads(json.dumps(route))
        rr["start_time"], rr["end_time"] = mv(rr["start_time"]), mv(rr["end_time"])
        for s in rr["sections"]:
            for end in ("departure", "arrival"):
                s[end]["time"] = mv(s[end]["time"])
        out.append(rr)
    return out


# ---------- 2b. 查店家資料（HERE Geocoding & Search）：補影片語料缺的營業時間、座標、地址 ----------
DAYS = ["MO", "TU", "WE", "TH", "FR", "SA", "SU"]   # 和 datetime.weekday() 同順序


def hours_on(opening_hours, depart):
    """HERE 的 openingHours → 出發當天的 (營業時段, 是否公休)。當天沒有資料回 (None, False)＝未知（HERE：沒列的日子不知道）。"""
    import re
    day, spans, closed, known = DAYS[depart.weekday()], [], False, False
    for block in opening_hours or []:
        for x in block.get("structured", []):
            days = re.search(r"BYDAY:([A-Z,]+)", x.get("recurrence", ""))
            if not days or day not in days.group(1).split(","):
                continue
            known = True
            d = x.get("duration", "")
            h, m = re.search(r"(\d+)H", d), re.search(r"(\d+)M", d)
            minutes = int(h.group(1)) * 60 + int(m.group(1)) if h and m else int(h.group(1)) * 60 if h else \
                sum(int(a) * b for a, b in zip(re.findall(r"\d+", d), (60, 1)))
            if minutes == 0:
                closed = True
                continue
            start = datetime.strptime(x["start"][1:5], "%H%M")
            spans.append([f"{start:%H:%M}", f"{start + timedelta(minutes=minutes):%H:%M}"])
    if not known:
        return None, False
    return ([], True) if closed and not spans else (spans, False)


GROUPS = {"正面": "reviews", "反面": "counter", "中立": "neutral"}   # 評論的立場 → 店家資料的欄位


def usable_reviews(shop):
    """可以當情境依據的評論：正面和中立（反面的不行）。"""
    return [*shop.get("reviews", []), *shop.get("neutral", [])]


def distance_m(a, b):
    from math import asin, cos, radians, sin, sqrt
    (la1, lo1), (la2, lo2) = map(lambda p: map(radians, p), (a, b))
    return 2 * 6371000 * asin(sqrt(sin((la2 - la1) / 2) ** 2 + cos(la1) * cos(la2) * sin((lo2 - lo1) / 2) ** 2))


def nearest_branch(shop, origin):
    """有好幾家分店的店（branches）→ 換成離出發地直線距離最近那家的座標、地址、營業時間；沒有分店的原樣回傳。origin＝"緯度,經度"。"""
    if not shop.get("branches"):
        return shop
    at = tuple(float(x) for x in origin.split(","))
    return {**shop, **min(shop["branches"], key=lambda b: distance_m(at, (b["lat"], b["lng"])))}


def here_match(shop, items):
    """同一家店：店名（去掉括號裡的分店）和 HERE 的名稱互相包含；影片語料有座標時還要在 match_max_m 內，取最近的。"""
    import re
    norm = lambda x: re.sub(r"[\W_]+", "", x).replace("臺", "台")
    key = norm(re.sub(r"[（(].*?[）)]", "", shop["name"]))
    named = [x for x in items if key and (key in norm(x["title"]) or norm(x["title"]) in key)]
    if shop.get("lat") is None:
        return named[0] if named else None
    dist = lambda x: distance_m((shop["lat"], shop["lng"]), (x["position"]["lat"], x["position"]["lng"]))
    near = [x for x in named if dist(x) <= setting("here", "match_max_m")]
    return min(near, key=dist) if near else None


def fill_hours(shop, opening_hours, depart):
    """影片沒有營業時間時，照出發當天從 HERE 的 openingHours 補。回傳 (新的店, 補了哪些)。"""
    out = {**shop}
    if shop.get("hours"):
        return out, []
    if night := [x for x in hours_on(opening_hours, depart - timedelta(days=1))[0] or [] if x[1] <= x[0]]:
        out["night_hours"] = night   # 前一天開過午夜的：半夜用餐可能還在這段裡
    spans, closed = hours_on(opening_hours, depart)
    if closed:
        out["closed_weekdays"] = sorted(set(shop.get("closed_weekdays") or []) | {depart.weekday()})
        out["hours"] = [["00:00", "00:00"]]   # 只為了讓 check_hours 走到公休判斷
        return out, ["公休日"]
    if spans:
        out["hours"] = spans
        return out, ["營業時間"]
    return out, []


def enrich(shop, item, depart):
    """只補影片語料缺的欄位，不改已有的（價格 HERE 沒有，照舊）。回傳 (新的店, 補了哪些)。"""
    out, filled = fill_hours({**shop, "here_id": item["id"]}, item.get("openingHours"), depart)
    if shop.get("lat") is None:
        out["lat"], out["lng"] = item["position"]["lat"], item["position"]["lng"]
        filled.append("座標")
    if not shop.get("address"):
        out["address"] = item["address"]["label"]
        filled.append("地址")
    return out, filled


def here_search(q, at):
    """呼叫 HERE /discover：有座標就在附近找，沒有就在臺中市範圍找。只送店名與座標。"""
    import urllib.parse
    import urllib.request
    key = os.environ.get("HERE_API_KEY", "").strip()
    if not key:
        return []   # 沒有金鑰＝查不到
    center = f"{at[0]},{at[1]};r={setting('here', 'near_radius_m')}" if at else setting("here", "city_circle")
    query = urllib.parse.urlencode({"q": q, "in": f"circle:{center}", "lang": setting("here", "lang"),
                                    "limit": setting("here", "limit"), "apiKey": key})
    try:
        with urllib.request.urlopen(f"{setting('here', 'base_url')}/discover?{query}", timeout=10) as r:
            return json.load(r).get("items", [])
    except OSError:
        return []   # 查不到就不補，該欄位維持未知（U）


def here_lookup(search=here_search, cache=None):
    """回傳 look(店, 出發時刻) → (補過的店, 補了哪些)；同一家只查一次，語料已事先查過的（有 geo_source）不連網。"""
    cache = {} if cache is None else cache

    def look(shop, depart):
        if shop.get("geo_source"):
            return fill_hours(shop, shop.get("opening_hours"), depart)
        if shop["id"] not in cache:
            at = (shop["lat"], shop["lng"]) if shop.get("lat") is not None else None
            cache[shop["id"]] = search(shop["name"], at)
        item = here_match(shop, cache[shop["id"]])
        return enrich(shop, item, depart) if item else (shop, [])
    return look


def tdx_get(path, **params):
    import tdx  # 延後載入：offline 不需要金鑰
    status, text = tdx.call(path, **params)
    return status, text


def eta_fetcher(call=tdx_get, now=datetime.now):
    """回傳 get_eta(路線號, 出發時刻)：出發時間在 realtime_horizon_min 內才查 N1（同一路線只查一次），
    否則回 None（上車查核改用表定發車）；查詢失敗回空清單（上車判 U）。"""
    cache = {}

    def get(route_name, depart):
        if depart - now() > timedelta(minutes=setting("defaults", "realtime_horizon_min")):
            return None
        if route_name not in cache:
            status, text = call(f"/basic/v2/Bus/EstimatedTimeOfArrival/City/Taichung/{route_name}")
            cache[route_name] = json.loads(text) if status == 200 else []
        return cache[route_name]
    return get


# N1 的 StopStatus：0 正常、1 尚未發車、2 交管不停靠、3 末班車已過、4 今日未營運
STOP_STATUS = {1: "尚未發車", 2: "交管不停靠", 3: "末班車已過", 4: "今天沒開"}
NO_LIVE = {"minutes": None, "time": None, "status": "沒有即時資料"}


def live_bus(bus, etas, now):
    """一條公車在上車站的即時到站：{"minutes": 幾分鐘後, "time": 還沒發車時的下一班時刻, "status": 其他狀況}。
    同一站名去程回程都停時，用「上車站排在下車站前面」決定方向。"""
    here = heading_rows(bus, etas)
    if coming := [e for e in here if arriving(e)]:
        minutes = int(min(seconds_left(e, now) for e in coming) // 60)
        return {**NO_LIVE, "status": "即將進站"} if minutes < 1 else {"minutes": minutes, "time": None, "status": None}
    if times := [e["NextBusTime"] for e in here if e["StopStatus"] == 1 and e.get("NextBusTime")]:
        return {"minutes": None, "time": min(times)[11:16], "status": None}
    return {**NO_LIVE, "status": STOP_STATUS.get(here[0]["StopStatus"], NO_LIVE["status"])} if here else NO_LIVE


def plate_at(bus, etas, now):
    """下一班到上車站的車牌；TDX 沒給回 None。"""
    coming = [e for e in heading_rows(bus, etas) if arriving(e)]
    return real_plate(min(coming, key=lambda e: seconds_left(e, now))) if coming else None


def stop_line(bus, etas, now, plate=None):
    """上車站到下車站的每一站還幾分到；TDX 沒資料回 None。plate：已經搭上的車牌，沒給就看下一班到上車站的那台。
    at：那台車下一個要到第幾站（0 是上車站，負的是還差幾站才到上車站；不知道是 None）。"""
    run = run_between(bus, etas)
    if not run:
        return None
    rows, start, end = run
    plate = plate or plate_at(bus, rows, now)
    times = [minutes_to(e, now, plate) for e in rows]
    if all(t is None for t in times[start:end + 1]):
        return None
    at = next((i - start for i, t in enumerate(times) if t is not None), None) if plate else None
    return {"plate": plate, "at": at, "stops": [{"name": e["StopName"]["Zh_tw"], "minutes": t} for e, t in list(zip(rows, times))[start:end + 1]]}


def arrivals(bus, etas, now):
    """接下來到上車站的每一班：車牌、幾分後到、那台車幾分後到下車站（不知道是 None）。"""
    run = run_between(bus, etas)
    if not run or not arriving(run[0][run[1]]):
        return []
    rows, start, end = run
    out = {}
    for x in rows[start].get("Estimates") or [rows[start]]:
        if x.get("EstimateTime") is not None:
            plate = real_plate(x)
            later = minutes_to(rows[end], now, plate) if plate else None
            here = max(0, int(seconds_left(rows[start], now, x["EstimateTime"]) // 60))
            out.setdefault((here, plate), {"plate": plate, "minutes": here, "to_minutes": later if later is not None and later >= here else None})
    return [out[k] for k in sorted(out, key=lambda k: k[0])]


def minutes_to(e, now, plate):
    """這一站還幾分到；plate 有給就只看那台車。"""
    waits = [x["EstimateTime"] for x in [e, *(e.get("Estimates") or [])] if x.get("EstimateTime") is not None
             and (plate is None or x.get("PlateNumb") == plate)] if arriving(e) else []
    return max(0, int(seconds_left(e, now, min(waits)) // 60)) if waits else None


def run_between(bus, etas):
    """這路車從上車站開往下車站的那個方向 → (依站序排好的資料, 上車站, 下車站)；找不到回 None。"""
    runs = {}
    for e in etas:
        if e["RouteName"]["Zh_tw"] == bus["bus"]:
            runs.setdefault((e.get("SubRouteUID"), e["Direction"]), []).append(e)
    cuts = []
    for rows in runs.values():
        rows.sort(key=lambda e: e.get("StopSequence") or 0)
        if cut := cut_between([e["StopName"]["Zh_tw"] for e in rows], bus["from"], bus["to"]):
            cuts.append((rows, *cut))
    return min(cuts, key=lambda c: c[2] - c[1], default=None)


def cut_between(names, a, b):
    """站名串裡從 a 到後面的 b 最短的一段 → (開始, 結束)；沒有回 None。"""
    pairs = [(i, j) for i, x in enumerate(names) if x == a for j in range(i + 1, len(names)) if names[j] == b]
    return min(pairs, key=lambda p: p[1] - p[0], default=None)


def stops_between(network, bus, a, b):
    """離線路網（bus_network.json）裡這路車從 a 到 b 的站名；站名寫法不同就去掉括號再比，還是找不到就只列這兩站。"""
    return [a, *(s["name"] for s in stops_on(network, bus, a, b)[1:-1]), b]


def stops_on(network, bus, a, b):
    """離線路網裡這路車從 a 到 b 的每一站（有座標，畫地圖用）；找不到回 []。"""
    bare = lambda name: name.split("(")[0]
    lines = [[network["stations"][i] for i in r["stations"]] for r in network["routes"] if r["name"] == bus]
    for same in (str, bare):
        found = [line[cut[0]:cut[1] + 1] for line in lines if (cut := cut_between([same(s["name"]) for s in line], same(a), same(b)))]
        if found:
            return min(found, key=len)
    return []


def direct_buses(network, bus, a, b, shop=None, meters=0):
    """知識圖譜：同一站上車、一班就能到的其他路線 [{bus, to, lat, lng, walk}]，坐的站數少的排前面。
    下車站是 b；給了店的座標時，下車後走得到店（meters 公尺內）的站也算，walk 是走幾分。繞太遠（站數超過兩倍）的不列。"""
    minutes = lambda m: round(m * setting("graph", "detour") / setting("graph", "walk_m_per_min"))
    stations, found = network["stations"], {}
    for r in network["routes"]:
        line = [stations[i] for i in r["stations"]]
        starts = [i for i, s in enumerate(line) if s["name"] == a]
        for i in starts:
            for j in range(i + 1, len(line)):
                end = line[j]
                m = distance_m(shop, (end["lat"], end["lng"])) if shop else None
                if end["name"] == b or (shop and m <= meters):
                    rank = (end["name"] != b, m or 0, j - i)   # 同一路線有好幾站可以下：先選原本那站，再選離店最近的
                    if r["name"] not in found or rank < found[r["name"]][0]:
                        found[r["name"]] = (rank, j - i, {"bus": r["name"], "toward": r.get("toward"), "to": end["name"], "lat": end.get("lat"), "lng": end.get("lng"), "walk": None if m is None else minutes(m)})
    base = found[bus][1] if bus in found else min((h for _, h, _ in found.values()), default=0)
    keep = sorted((h, n, x) for n, (_, h, x) in found.items() if n != bus and h <= 2 * max(2, base))
    return [x for *_, x in keep]


def find_stations(network, text, limit=5, same_m=300):
    """用站名找站牌 [{name, lat, lng, buses}]。同名又很近的（馬路兩邊）併成一個，座標取中間；名稱越像、路線越多的排前面。沒有車停的不列。"""
    norm = lambda name: name.replace("台", "臺").replace(" ", "").lower()
    want, buses, groups = norm(text), {}, []
    for r in network["routes"]:
        for i in r["stations"]:
            buses.setdefault(i, set()).add(r["name"])
    for i, s in network["stations"].items():
        if i not in buses or not want or want not in norm(s["name"]):
            continue
        near = next((g for g in groups if g[0]["name"] == s["name"] and distance_m((g[0]["lat"], g[0]["lng"]), (s["lat"], s["lng"])) <= same_m), None)
        groups.append([s | {"buses": buses[i]}]) if near is None else near.append(s | {"buses": buses[i]})
    mean = lambda values: sum(values) / len(values)
    found = [{"name": g[0]["name"], "lat": mean([s["lat"] for s in g]), "lng": mean([s["lng"] for s in g]), "buses": sorted(set().union(*(s["buses"] for s in g)))} for g in groups]
    likeness = lambda name: (name != want, name.split("(")[0] != want, not name.startswith(want))
    return sorted(found, key=lambda x: (likeness(norm(x["name"])), -len(x["buses"]), x["name"]))[:limit]


def direct_rides(network, origin, shop, meters, start_meters=None):
    """知識圖譜：從 origin 走得到的每一站，搭一班車、下車走得到 shop 的公車，走路少的排前面。每路車只留走最少的那種搭法。
    start_meters：上車站要離 origin 多近（沒給同 meters）。
    walk_in：走到上車站幾分；walk：下車後走幾分；minutes：估的車程。"""
    minutes = lambda m: round(m * setting("graph", "detour") / setting("graph", "walk_m_per_min"))
    at = lambda s: {"lat": s["lat"], "lng": s["lng"]}
    stations, best = network["stations"], {}
    near = lambda point, limit: {i: d for i, s in stations.items() if (d := distance_m(point, (s["lat"], s["lng"]))) <= limit}
    starts, ends = near(origin, meters if start_meters is None else start_meters), near(shop, meters)
    for r in network["routes"]:
        line = r["stations"]
        rides = [(starts[a] + ends[b], j - i, a, b, r.get("toward")) for i, a in enumerate(line) if a in starts for j, b in enumerate(line) if j > i and b in ends]
        if rides and min(rides)[:4] < best.get(r["name"], ((float("inf"),),))[0][:4]:
            best[r["name"]] = (min(rides),)
    out = []
    for name, ((_, hops, a, b, toward),) in sorted(best.items(), key=lambda kv: kv[1]):
        walk_in, walk, a, b = starts[a], ends[b], stations[a], stations[b]
        out.append({"bus": name, "toward": toward, "from": a["name"], "to": b["name"], "from_location": at(a), "to_location": at(b),
                    "walk_in": minutes(walk_in), "walk": minutes(walk), "minutes": hops * setting("graph", "ride_min_per_stop")})
    return out


def ride_minutes(bus, etas, now, plate):
    """搭上的那台車還幾分到下車站；TDX 沒有那台車的資料回 None。"""
    stops = [e for e in etas if e["RouteName"]["Zh_tw"] == bus["bus"] and e["StopName"]["Zh_tw"] == bus["to"]]
    waits = [seconds_left(e, now, x["EstimateTime"]) for e in stops for x in [e, *(e.get("Estimates") or [])]
             if x.get("PlateNumb") == plate and x.get("EstimateTime") is not None]
    return max(0, int(min(waits) // 60)) if waits else None


def arriving(e):
    return e.get("EstimateTime") is not None and e["StopStatus"] in (0, 1)


def seconds_left(e, now, estimate=None):
    """TDX 估的秒數扣掉這筆資料已經過了多久。"""
    return (e["EstimateTime"] if estimate is None else estimate) - (now - datetime.fromisoformat(e["SrcUpdateTime"]).replace(tzinfo=None)).total_seconds()


def real_plate(e):
    return e.get("PlateNumb") if e.get("PlateNumb") not in ("", "-1") else None


def near_buses(records, at, now, fresh_s=180):
    """TDX 公車 GPS（RealTimeByFrequency）→ 離 at 由近到遠的車：plate、meters、direction。太久沒回報位置、已收班（DutyStatus 2）的不列。"""
    out = []
    for e in records:
        p, plate = e.get("BusPosition") or {}, real_plate(e)
        when = e.get("GPSTime")
        if not plate or p.get("PositionLat") is None or e.get("DutyStatus") == 2 or not when:
            continue
        if (now - datetime.fromisoformat(when).replace(tzinfo=None)).total_seconds() > fresh_s:
            continue
        out.append({"plate": plate, "meters": round(distance_m(at, (p["PositionLat"], p["PositionLon"]))), "direction": e.get("Direction")})
    return sorted(out, key=lambda b: b["meters"])


def heading_rows(bus, etas):
    """這路車在上車站、往下車站方向的資料。"""
    rows = [e for e in etas if e["RouteName"]["Zh_tw"] == bus["bus"]]
    at = lambda e, stop: e["StopName"]["Zh_tw"] == stop
    heading = lambda e: any(at(d, bus["to"]) and d["Direction"] == e["Direction"] and d["StopSequence"] > e["StopSequence"] for d in rows)
    here = [e for e in rows if at(e, bus["from"])]
    return [e for e in here if heading(e)] or ([] if any(at(e, bus["to"]) for e in rows) else here)


# ---------- 3. 查核 ----------
def price_fit(price, budget):
    """價格和預算差多少（budget 是 None＝不限預算）：上限不到預算的 price_min_ratio 算「偏低」。只影響挑店與排序，不影響預算通不通過。"""
    if budget is None:
        return "不限"
    if not price:
        return "不明"
    return "偏低" if price[1] < setting("ranking", "price_min_ratio") * budget else "接近"


def check_budget(price, budget, cap_only=False):
    """cap_only：預算只當上限，便宜多少都不提醒。"""
    if budget is None:
        return T, "不限預算"
    if not price:
        return U, "查不到價格"
    lo, hi = price
    if hi <= budget:
        cheap = "，但比預算低很多" if not cap_only and price_fit(price, budget) == "偏低" else ""
        return T, f"{lo if lo == hi else f'{lo}–{hi}'} 元，在 {budget} 元內{cheap}"
    if lo > budget:
        return F, f"最低 {lo} 元已超過 {budget} 元"
    return U, f"{lo}–{hi} 元跨過預算 {budget} 元"


WEEK = "一二三四五六日"


def check_hours(hours, arrive, meal_min, closed=(), slack=0, night=()):
    """hours：當天營業時段 [["11:30","14:00"],["17:30","21:00"]]；closed：公休星期（0=週一）。
    打烊早於開店視為跨午夜（17:00–00:00）。slack：早到或晚離幾分鐘內仍算可以（時間都是大約）。
    night：前一天的營業時段；跨午夜的（17:00–02:00）凌晨還算有開。"""
    leave = arrive + timedelta(minutes=meal_min)
    # 說明欄常寫 24:00，strptime 不收，當成 00:00（下面會視為跨午夜）
    at = lambda h: datetime.combine(arrive.date(), datetime.strptime(h.replace("24:00", "00:00"), "%H:%M").time())
    spans = [(o, c, at(o) - timedelta(days=1), at(c)) for o, c in night if at(c) <= at(o)]
    shut = arrive.weekday() in closed
    for o, c in () if shut else hours or ():
        open_t, close_t = at(o), at(c)
        spans.append((o, c, open_t, close_t + timedelta(days=1) if close_t <= open_t else close_t))
    for o, c, open_t, close_t in spans:
        if open_t <= arrive and leave <= close_t:
            return T, f"{arrive:%H:%M} 到、{leave:%H:%M} 吃完，{c} 打烊前"
    minutes = lambda gap: round(gap.total_seconds() / 60)
    for o, c, open_t, close_t in spans:
        wait, late = minutes(open_t - arrive), minutes(max(arrive, open_t) + timedelta(minutes=meal_min) - close_t)
        if wait <= slack and late <= slack:
            if late > 0:
                return T, f"{arrive:%H:%M} 到、{max(arrive, open_t) + timedelta(minutes=meal_min):%H:%M} 吃完，比 {c} 打烊晚 {late} 分（緩衝內），用餐抓短一點"
            return T, f"{arrive:%H:%M} 到，{o} 才開，等 {wait} 分（緩衝內）"
    if shut:
        return F, f"週{WEEK[arrive.weekday()]}公休"
    if not hours:
        return U, "缺營業時間"
    return F, f"{arrive:%H:%M} 到、{leave:%H:%M} 吃完，不在營業時段 {'、'.join(f'{o}–{c}' for o, c in hours)} 內"


def walk_minutes(section):
    """一段步行幾分鐘：捨去秒數，查核與顯示用同一個數字。"""
    return section["travelSummary"]["duration"] // 60


def check_route(route, walk_min, dine, slack=0, now=None):
    """dine：訂位時間。晚到 slack 分內仍算可以；now 有給時，出發時間已經過了的方案不行。"""
    start, end = datetime.fromisoformat(route["start_time"]), datetime.fromisoformat(route["end_time"])
    if now and start < now:
        return F, f"要 {start:%H:%M} 出發，已經來不及"
    late = math.floor((end - dine).total_seconds() / 60)   # 都以分鐘比，和畫面顯示的一致
    if late > slack:
        return F, f"{end:%H:%M} 才到，比訂位的 {dine:%H:%M} 晚 {late} 分"
    for s in route["sections"]:
        if s["type"] == "drive":
            return F, "路段含計程車／開車（D018）"
        if s["type"] == "pedestrian" and walk_minutes(s) > walk_min:
            return F, f"單段步行 {walk_minutes(s)} 分超過 {walk_min} 分"
    way = "走路就到，不用搭公車" if [s["type"] for s in route["sections"]] == ["pedestrian"] else "全程公車＋步行"
    return T, way + (f"，會比訂位晚 {late} 分到（緩衝內）" if late > 0 else "")


def check_transfers(route, buffer_min, max_transfers):
    """式 4.2：每個轉乘點 前段抵達＋轉乘步行（＝前一段的抵達時刻）＋緩衝 ≤ 後段發車；轉乘次數 ≤ N_max。
    時間來自旅運規劃（推測依班表推算），不是即時資料。"""
    if route["transfers"] > max_transfers:
        return F, f"轉乘 {route['transfers']} 次超過上限 {max_transfers} 次"
    seen_bus, prev_arrival = False, None
    for s in route["sections"]:
        if s["type"] == "transit":
            dep = datetime.fromisoformat(s["departure"]["time"])
            if seen_bus and (ready := prev_arrival + timedelta(minutes=buffer_min)) > dep:
                return F, f"轉乘 {s.get('transport', {}).get('name', '')} 來不及：{ready:%H:%M} 才能上車，車 {dep:%H:%M} 開"
            seen_bus = True
        prev_arrival = datetime.fromisoformat(s["arrival"]["time"])
    return T, f"轉乘 {route['transfers']} 次，每次至少留 {buffer_min} 分緩衝"


def check_boarding(route, etas, depart, buffer_min, wait_max_min):
    """式 4.1：t_ready = 出發時刻 + 走到上車站 + 緩衝；需有一班車 t_ready ≤ 到站 ≤ t_ready + W_max。
    etas：該路線的 N1 預估到站紀錄；到站時刻 = SrcUpdateTime（業者端）+ 倒數秒數（DESIGN §4.1）。
    etas 為 None（出發時間超出即時預估範圍）時，改用方案的表定發車時刻。
    已知班次涵蓋到窗口結束仍沒有可搭的才判 F；預估沒涵蓋到窗口結束就判 U。
    ponytail: 只比站名與路線號，不比方向與子路線；第一段公車才查，轉乘段用班表（check_transfers）。"""
    i, bus = next((i, s) for i, s in enumerate(route["sections"]) if s["type"] == "transit")
    stop, name = bus["departure"]["place"].get("name", ""), bus["transport"]["name"]
    walk = sum((datetime.fromisoformat(s["arrival"]["time"]) - datetime.fromisoformat(s["departure"]["time"])
                for s in route["sections"][:i]), timedelta())
    ready = depart + walk + timedelta(minutes=buffer_min)
    latest = ready + timedelta(minutes=wait_max_min)
    if etas is None:
        times = [(datetime.fromisoformat(bus["departure"]["time"]), "班表")]
    else:
        times = sorted(
            (datetime.fromisoformat(e["SrcUpdateTime"]).replace(tzinfo=None) + timedelta(seconds=x["EstimateTime"]), x.get("PlateNumb", ""))
            for e in etas if e["StopName"]["Zh_tw"] == stop and e["RouteName"]["Zh_tw"] == name
            for x in e.get("Estimates") or [] if x.get("EstimateTime") is not None)
    if not times:
        return U, f"{name} 在「{stop}」沒有即時到站資料"
    if ok := [(t, p) for t, p in times if ready <= t <= latest]:
        t, plate = ok[0]
        if etas is None:
            return T, f"{name} 班表 {t:%H:%M} 到「{stop}」，你 {ready:%H:%M} 可上車；尚未確認即時到站"
        return T, f"{name}（{plate}）預估 {t:%H:%M} 到「{stop}」，你 {ready:%H:%M} 可上車"
    if times[-1][0] < latest:
        return U, f"{name} 即時預估只到 {times[-1][0]:%H:%M}，看不到 {ready:%H:%M}–{latest:%H:%M} 之間的車"
    return F, f"{name} 在 {ready:%H:%M}–{latest:%H:%M} 沒有車到「{stop}」（趕不上或要等超過 {wait_max_min} 分）"


def transit_burden(route, dine):
    """步行、候車、乘車分鐘與轉乘次數；候車 = 公車發車時刻 − 前一段抵達時刻（DESIGN §7.3，不重複相加）。
    比訂位時間早到、在店門口等的空檔也算候車。"""
    minutes = lambda a, b: (datetime.fromisoformat(b) - datetime.fromisoformat(a)).total_seconds() / 60
    out = {"walk": 0, "wait": max(0, minutes(route["end_time"], dine.isoformat())), "ride": 0, "transfers": route["transfers"]}
    prev_arrival = route["start_time"]
    for s in route["sections"]:
        dep, arr = s["departure"]["time"], s["arrival"]["time"]
        if s["type"] == "transit":
            out["wait"] += minutes(prev_arrival, dep)
            out["ride"] += minutes(dep, arr)
        else:
            out["walk"] += minutes(dep, arr)
        prev_arrival = arr
    return {k: round(v) for k, v in out.items()}


def score(rel, price, budget, burden):
    """式 4.4（只對通過的路線算）：w_sem·s_sem − w_food·c_food − w_walk·u_walk − w_wait·u_wait − w_rt·u_ride_transfer。
    ponytail: 式 4.4 的 s_ctx（情境標籤支持）與 u_evid（證據品質）還沒有資料可算，暫不納入。"""
    w = lambda k: setting("ranking", k)
    unit = lambda v, scale: min(v / scale, 1.0)
    c_food = 0 if budget is None else unit(max(0, budget - price[1]), budget)   # 比預算便宜多少；依使用者要求，和 Proposal（越便宜越好）相反
    u_rt = 0.5 * unit(burden["ride"], w("ride_scale_min")) + 0.5 * unit(burden["transfers"], w("transfer_scale"))
    return (w("w_sem") * rel - w("w_food") * c_food - w("w_walk") * unit(burden["walk"], w("walk_scale_min"))
            - w("w_wait") * unit(burden["wait"], w("wait_scale_min")) - w("w_ride_transfer") * u_rt)


def combine(states):
    if F in states:
        return F
    return T if all(s == T for s in states) else U


def match(checks):
    """各項查核的加權分數 0–1：通過的項目權重加總 ÷ 全部權重（D033）。"""
    weights = {k: setting("checks", "w_context") if k == "情境" else 1 for k in checks}
    return sum(w for k, w in weights.items() if checks[k][0] == T) / sum(weights.values())


def verdict(checks):
    """程式查的有一項不符合（F）就是 F；情境是 AI 判的，不符合不直接淘汰，只降成暫定。沒有 F 的話，加權分數過門檻就算通過，不用每項都查得到（D033）。"""
    if any(c[0] == F for k, c in checks.items() if k != "情境"):
        return F
    if checks.get("情境", (T,))[0] == F:
        return U
    return T if match(checks) >= setting("checks", "pass_score") else U


# ---------- 4. 主流程 ----------
def boarding(route, get_eta):
    """回傳 (狀態, 理由, 依據)；依據 timetable＝班表、live＝即時到站、None＝不用搭公車（RQ3 要分開統計）。
    出發時間是從班次往回推的：比方案的起步時間再早一個上車緩衝出門。"""
    bus = next((s for s in route["sections"] if s["type"] == "transit"), None)
    if bus is None:
        return T, "不用搭公車", None
    buffer = setting("defaults", "boarding_buffer_min")
    leave = datetime.fromisoformat(route["start_time"]) - timedelta(minutes=buffer)
    etas = get_eta(bus["transport"]["name"], leave)
    check = check_boarding(route, etas, leave, buffer, setting("defaults", "wait_max_min"))
    return (*check, "timetable" if etas is None else "live")


def recommend(args, restaurants, get_plans, get_eta=lambda route_name, depart: None, hits=None, verdicts=None):
    """回傳 (推薦, 不確定, 不通過, notes)；每筆有 r（餐廳）、rel（情境分數）、quote（支持評論）、state、checks。
    get_eta(路線號, 出門時刻) 回傳 N1 紀錄；None 表示沒有即時資料，上車查核改用表定發車。
    hits：已召回的 {id: {"score", "quote"}}；不給就依 args.context 召回。
    verdicts：驗證 agent 判的情境 {id: (狀態, 理由)}，多一項「情境」查核；不給就沒有這項。"""
    dine, now = datetime.fromisoformat(args.dine_at), datetime.now()   # dine：使用者說的時間＝餐廳訂位時間
    leave = getattr(args, "leave_at", None)   # 有給：現在就出發，查這個時間開的車，沒有訂位時間可比
    leave = leave and datetime.fromisoformat(leave)
    now = now if (leave or dine) > now else None   # 訂位時間已過只會發生在離線測試與當天重查，不檢查來不來得及
    # 情境完全不相符的店不進候選，交通再好也不推薦（D002：先情境、後交通）
    # hits：已召回的結果（agent 只查部分候選時傳入，分數才和整批召回一致）
    hits, notes = (hits, []) if hits is not None else retrieve(args.context, restaurants)
    relevant = sorted((r for r in restaurants if r["id"] in hits and not r.get("closed")), key=lambda r: (-hits[r["id"]]["score"], r["id"]))
    tag = lambda r: dict(r=r, rel=hits[r["id"]]["score"], quote=hits[r["id"]]["quote"])
    fit = lambda r: {"情境": verdicts[r["id"]]} if verdicts is not None else {}
    cap_only = getattr(args, "cap_only", False)   # 預算只當上限：不比價格接不接近
    results, cands = [], []
    slack = setting("defaults", "time_slack_min")   # 營業時間抓大約
    # 模組 6 粗篩：預算、營業已確定不符的不查 TDX，也不佔召回名額 K
    for r in relevant:
        budget = check_budget(r.get("price"), args.budget, cap_only)
        hours = check_hours(r.get("hours"), dine, args.meal, r.get("closed_weekdays", ()), slack, r.get("night_hours", ()))
        if F in (budget[0], hours[0]):
            results.append(dict(**tag(r), state=F,
                                checks={**fit(r), "預算": budget, "交通": (U, "未查（其他條件已不符）"), "營業": hours}))
        elif len(cands) < args.k:
            cands.append(r)
    for r in cands:
        budget = check_budget(r.get("price"), args.budget, cap_only)
        if r.get("lat") is None:
            results.append(dict(**tag(r), state=combine([budget[0], U]), checks={**fit(r), "預算": budget, "交通": (U, "缺座標，查不到公車")}))
            continue
        routes = get_plans(args.origin, r, leave, args.walk, by="depart") if leave else get_plans(args.origin, r, dine, args.walk)
        if isinstance(routes, int):
            hint = "，超過每分鐘 5 次，稍後重跑" if routes == 429 else ""
            results.append(dict(**tag(r), state=combine([budget[0], U]), checks={**fit(r), "預算": budget, "交通": (U, "TDX 查不到這個時間的公車路線（HTTP 404）" if routes == 404 else f"TDX 查詢失敗 HTTP {routes}{hint}")}))
            continue
        if not routes:
            results.append(dict(**tag(r), state=F, checks={**fit(r), "預算": budget, "交通": (F, "找不到公車方案")}))
            continue
        options = []
        for route in routes:
            arrive = datetime.fromisoformat(route["end_time"])
            meet = arrive if leave else dine   # 幾點開始用餐
            *aboard, basis = boarding(route, get_eta)
            checks = {**fit(r), "預算": budget, "交通": check_route(route, args.walk, meet, setting("defaults", "late_max_min"), now),
                      "上車": tuple(aboard),
                      "轉乘": check_transfers(route, setting("defaults", "transfer_buffer_min"), setting("defaults", "max_transfers")),
                      "營業": check_hours(r.get("hours"), max(arrive, meet), args.meal, r.get("closed_weekdays", ()), slack, r.get("night_hours", ()))}
            state = verdict(checks)
            s = match(checks) - 1 + score(hits[r["id"]]["score"], r.get("price"), None if cap_only else args.budget, transit_burden(route, meet)) if state == T else None
            options.append((state, route["travel_time"], checks, route, s, arrive > meet, basis))
        # 每店只保留一條代表路線（D008）：有通過的路線時取式 4.4 分數最高者；否則依狀態（U > F）再比旅行時間
        state, tt, checks, route, s, _, basis = min(options, key=lambda o: ({T: 0, U: 1, F: 2}[o[0]], o[5], -(o[4] or 0), o[1]))   # 同狀態時，不遲到的優先
        results.append(dict(**tag(r), state=state, checks=checks, route=route, score=s, basis=basis))
    ok = sorted([x for x in results if x["state"] == T], key=lambda x: (-x["score"], x["r"]["id"]))[:setting("defaults", "max_results")]
    maybe = [x for x in results if x["state"] == U]
    no = [x for x in results if x["state"] == F]
    return ok, maybe, no, notes


def describe_route(route):
    parts = []
    for s in route["sections"]:
        if s["type"] == "transit":
            parts.append(f"{s['departure']['time'][11:16]} 搭 {s['transport']['name']} 到 {s['arrival']['place'].get('name', '')}")
        elif s["type"] == "pedestrian":
            parts.append(f"走 {walk_minutes(s)} 分")
    return "，".join(parts) + f"（{route['end_time'][11:16]} 抵達，{route['transfers']} 次轉乘）"


def show(ok, maybe, no, context):
    print("\n== 推薦（全部條件通過）==")
    for i, x in enumerate(ok, 1):
        print(f"{i}. {x['r']['name']}  情境分數 {x['rel']}")
        if x.get("explanation"):
            print(f"   說明（{x['explanation_source']}）：{x['explanation']}")
        quote = x["quote"]
        print(f"   評論依據：「{quote}」" if quote else f"   評論依據：無（店名符合「{context}」）")
        print(f"   交通：{describe_route(x['route'])}")
        for k, (st, why) in x["checks"].items():
            print(f"   {k} {st}：{why}")
    if not ok:
        print("（沒有全部通過的餐廳）")
    for title, group in (("== 不確定（請自行確認）==", maybe), ("== 不通過 ==", no)):
        print("\n" + title)
        if not group:
            print("（無）")
        for x in group:
            bad = "；".join(f"{k} {st}：{why}" for k, (st, why) in x["checks"].items() if st != T)
            print(f"- {x['r']['name']}：{bad}")


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--context", required=True, help="用餐情境，例如 慶生、約會")
    p.add_argument("--budget", type=int, required=True, help="每人預算（元）")
    p.add_argument("--dine-at", required=True, help="訂位（用餐）時間，例如 2026-11-20T19:00（須晚於現在）；出發時間由程式回推")
    p.add_argument("--origin", required=True, help="出發地 緯度,經度")
    p.add_argument("--meal", type=int, default=setting("defaults", "meal_min"), help="用餐分鐘（未給時為假設值）")
    p.add_argument("--walk", type=int, default=setting("defaults", "walk_min"), help="單段步行上限分鐘")
    p.add_argument("--k", type=int, default=setting("defaults", "recall_k"), help="情境召回幾家")
    p.add_argument("--offline", action="store_true")
    p.add_argument("--data", default=str(HERE / "restaurants_sample.json"),
                   help="餐廳資料；真實資料由 offline-data/2_餐廳抽取.ipynb 產生在 ../../offline-data/restaurants.json")
    args = p.parse_args()
    data = json.loads(Path(args.data).read_text(encoding="utf-8"))["restaurants"]
    ok, maybe, no, notes = (recommend(args, data, plans_offline) if args.offline
                            else recommend(args, data, plans_online, eta_fetcher()))
    import explain
    notes += explain.explain(ok, args.context, use_llm=not args.offline)
    for n in notes:
        print("※", n)
    show(ok, maybe, no, args.context)
    if args.offline:
        print("\n※ --offline：所有店都套用同一份實測路線樣本，交通結果不代表真實路線。")


if __name__ == "__main__":
    main()
