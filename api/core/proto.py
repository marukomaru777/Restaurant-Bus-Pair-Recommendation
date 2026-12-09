"""最小原型：情境召回 → TDX 公車方案 → 時間線 → T／F／U 查核 → 排序。

用法（在 api/core/ 底下執行；金鑰放 repo 根目錄 .env，預設值在 config.toml）：
    python proto.py --context 慶生 --budget 600 --dine-at 2026-11-20T19:00 --origin 24.1372,120.6869
    python proto.py ... --offline        # 不呼叫 TDX，用 api/tdx/samples 的回應樣本跑流程
    python proto.py selftest             # 依 OpenSpec 情境檢查判定規則

ponytail: 這裡跳過 LLM 解析（需求直接用參數給；API 的 /parse 有）與圖譜；接上後查核與排序邏輯不用改。
"""
import argparse
import json
import math
import os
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


def plans_online(origin, r, when, walk_min, top=5, by="arrival"):
    """TDX 公車方案。by="arrival"：when 是要到的時間（訂位時間），往回推出發；by="depart"：when 是出發時間。"""
    import tdx  # 延後載入：selftest／offline 不需要金鑰

    def ask(at):
        status, text = tdx.call("/maas/routing", origin=origin, destination=f"{r['lat']},{r['lng']}",
                                gc="1.0", top=str(top), transit="5", **{by: at.strftime("%Y-%m-%dT%H:%M:%S")},
                                first_mile_mode="0", first_mile_time=str(walk_min),
                                last_mile_mode="0", last_mile_time=str(walk_min))
        if status != 200:
            return status  # 工具失敗 → 交通條件 U（429 通常是同一把金鑰同時有人在跑）
        return json.loads(text).get("data", {}).get("routes", [])
    return in_time(ask, when) if by == "arrival" else ask(when)


def plans_offline(origin, r, dine, walk_min):
    """用實測樣本，平移成訂位時間前 5 分鐘到，只為了讓流程能離線跑。"""
    routes = json.loads((TDX_DIR / "samples" / "trip_walk_gc0.json").read_text(encoding="utf-8"))["data"]["routes"]
    out = []
    for route in routes:
        shift = dine - timedelta(minutes=5) - datetime.fromisoformat(route["end_time"])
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
    import tdx  # 延後載入：selftest／offline 不需要金鑰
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
    rows = [e for e in etas if e["RouteName"]["Zh_tw"] == bus["bus"]]
    at = lambda e, stop: e["StopName"]["Zh_tw"] == stop
    heading = lambda e: any(at(d, bus["to"]) and d["Direction"] == e["Direction"] and d["StopSequence"] > e["StopSequence"] for d in rows)
    here = [e for e in rows if at(e, bus["from"])]
    here = [e for e in here if heading(e)] or ([] if any(at(e, bus["to"]) for e in rows) else here)
    coming = [e for e in here if e.get("EstimateTime") is not None and e["StopStatus"] in (0, 1)]
    if coming:
        left = lambda e: e["EstimateTime"] - (now - datetime.fromisoformat(e["SrcUpdateTime"]).replace(tzinfo=None)).total_seconds()
        minutes = int(min(map(left, coming)) // 60)
        return {**NO_LIVE, "status": "即將進站"} if minutes < 1 else {"minutes": minutes, "time": None, "status": None}
    if times := [e["NextBusTime"] for e in here if e["StopStatus"] == 1 and e.get("NextBusTime")]:
        return {"minutes": None, "time": min(times)[11:16], "status": None}
    return {**NO_LIVE, "status": STOP_STATUS.get(here[0]["StopStatus"], NO_LIVE["status"])} if here else NO_LIVE


# ---------- 3. 查核 ----------
def check_budget(price, budget):
    if not price:
        return U, "查不到價格"
    lo, hi = price
    if hi <= budget:
        return T, f"{lo}–{hi} 元，在 {budget} 元內"
    if lo > budget:
        return F, f"最低 {lo} 元已超過 {budget} 元"
    return U, f"{lo}–{hi} 元跨過預算 {budget} 元"


WEEK = "一二三四五六日"


def check_hours(hours, arrive, meal_min, closed=(), slack=0):
    """hours：當天營業時段 [["11:30","14:00"],["17:30","21:00"]]；closed：公休星期（0=週一）。
    打烊早於開店視為跨午夜（17:00–00:00）。slack：早到或晚離幾分鐘內仍算可以（時間都是大約）。
    ponytail: 凌晨到店算前一天時段的情況不處理。"""
    if not hours:
        return U, "缺營業時間"
    if arrive.weekday() in closed:
        return F, f"週{WEEK[arrive.weekday()]}公休"
    leave = arrive + timedelta(minutes=meal_min)
    # 說明欄常寫 24:00，strptime 不收，當成 00:00（下面會視為跨午夜）
    at = lambda h: datetime.combine(arrive.date(), datetime.strptime(h.replace("24:00", "00:00"), "%H:%M").time())
    spans = []
    for o, c in hours:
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
    return T, "全程公車＋步行" + (f"，會比訂位晚 {late} 分到（緩衝內）" if late > 0 else "")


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
    """式 4.4（只對全 T 的路線算）：w_sem·s_sem − w_food·c_food − w_walk·u_walk − w_wait·u_wait − w_rt·u_ride_transfer。
    ponytail: 式 4.4 的 s_ctx（情境標籤支持）與 u_evid（證據品質）還沒有資料可算，暫不納入。"""
    w = lambda k: setting("ranking", k)
    unit = lambda v, scale: min(v / scale, 1.0)
    c_food = unit(sum(price) / 2, budget)
    u_rt = 0.5 * unit(burden["ride"], w("ride_scale_min")) + 0.5 * unit(burden["transfers"], w("transfer_scale"))
    return (w("w_sem") * rel - w("w_food") * c_food - w("w_walk") * unit(burden["walk"], w("walk_scale_min"))
            - w("w_wait") * unit(burden["wait"], w("wait_scale_min")) - w("w_ride_transfer") * u_rt)


def combine(states):
    if F in states:
        return F
    return T if all(s == T for s in states) else U


# ---------- 4. 主流程 ----------
def boarding(route, get_eta):
    """出發時間是從班次往回推的：比方案的起步時間再早一個上車緩衝出門。"""
    bus = next((s for s in route["sections"] if s["type"] == "transit"), None)
    if bus is None:
        return T, "不用搭公車"
    buffer = setting("defaults", "boarding_buffer_min")
    leave = datetime.fromisoformat(route["start_time"]) - timedelta(minutes=buffer)
    etas = get_eta(bus["transport"]["name"], leave)
    return check_boarding(route, etas, leave, buffer, setting("defaults", "wait_max_min"))


def recommend(args, restaurants, get_plans, get_eta=lambda route_name, depart: None, hits=None):
    """回傳 (推薦, 不確定, 不通過, notes)；每筆有 r（餐廳）、rel（情境分數）、quote（支持評論）、state、checks。
    get_eta(路線號, 出門時刻) 回傳 N1 紀錄；None 表示沒有即時資料，上車查核改用表定發車。
    hits：已召回的 {id: {"score", "quote"}}；不給就依 args.context 召回。"""
    dine, now = datetime.fromisoformat(args.dine_at), datetime.now()   # dine：使用者說的時間＝餐廳訂位時間
    now = now if dine > now else None   # 訂位時間已過只會發生在離線測試與當天重查，不檢查來不來得及
    # 情境完全不相符的店不進候選，交通再好也不推薦（D002：先情境、後交通）
    # hits：已召回的結果（agent 只查部分候選時傳入，分數才和整批召回一致）
    hits, notes = (hits, []) if hits is not None else retrieve(args.context, restaurants)
    relevant = sorted((r for r in restaurants if r["id"] in hits and not r.get("closed")), key=lambda r: (-hits[r["id"]]["score"], r["id"]))
    tag = lambda r: dict(r=r, rel=hits[r["id"]]["score"], quote=hits[r["id"]]["quote"])
    results, cands = [], []
    slack = setting("defaults", "time_slack_min")   # 營業時間抓大約
    # 模組 6 粗篩：預算、營業已確定不符的不查 TDX（每家省 13 秒），也不佔召回名額 K
    for r in relevant:
        budget = check_budget(r.get("price"), args.budget)
        hours = check_hours(r.get("hours"), dine, args.meal, r.get("closed_weekdays", ()), slack)
        if F in (budget[0], hours[0]):
            results.append(dict(**tag(r), state=F,
                                checks={"預算": budget, "交通": (U, "未查（其他條件已不符）"), "營業": hours}))
        elif len(cands) < args.k:
            cands.append(r)
    for r in cands:
        budget = check_budget(r.get("price"), args.budget)
        if r.get("lat") is None:
            results.append(dict(**tag(r), state=combine([budget[0], U]), checks={"預算": budget, "交通": (U, "缺座標，查不到公車")}))
            continue
        routes = get_plans(args.origin, r, dine, args.walk)
        if isinstance(routes, int):
            hint = "，超過每分鐘 5 次，稍後重跑" if routes == 429 else ""
            results.append(dict(**tag(r), state=combine([budget[0], U]), checks={"預算": budget, "交通": (U, f"TDX 查詢失敗 HTTP {routes}{hint}")}))
            continue
        if not routes:
            results.append(dict(**tag(r), state=F, checks={"預算": budget, "交通": (F, "找不到公車方案")}))
            continue
        options = []
        for route in routes:
            arrive = datetime.fromisoformat(route["end_time"])
            checks = {"預算": budget, "交通": check_route(route, args.walk, dine, setting("defaults", "late_max_min"), now),
                      "上車": boarding(route, get_eta),
                      "轉乘": check_transfers(route, setting("defaults", "transfer_buffer_min"), setting("defaults", "max_transfers")),
                      "營業": check_hours(r.get("hours"), max(arrive, dine), args.meal, r.get("closed_weekdays", ()), slack)}
            state = combine([c[0] for c in checks.values()])
            s = score(hits[r["id"]]["score"], r.get("price"), args.budget, transit_burden(route, dine)) if state == T else None
            options.append((state, route["travel_time"], checks, route, s, arrive > dine))
        # 每店只保留一條代表路線（D008）：有全 T 路線時取式 4.4 分數最高者；否則依狀態（U > F）再比旅行時間
        state, tt, checks, route, s, _ = min(options, key=lambda o: ({T: 0, U: 1, F: 2}[o[0]], o[5], -(o[4] or 0), o[1]))   # 同狀態時，不遲到的優先
        results.append(dict(**tag(r), state=state, checks=checks, route=route, score=s))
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
    return "，".join(parts) + f"（{route['end_time'][11:16]} 到店，{route['transfers']} 次轉乘）"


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


def selftest():
    # 對應 openspec/.../constraint-checking/spec.md 的情境
    assert check_budget([400, 800], 600)[0] == U          # 區間跨預算
    assert check_budget([700, 900], 600)[0] == F          # 下界超過預算
    assert check_budget([200, 500], 600)[0] == T
    assert check_budget(None, 600)[0] == U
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
    assert check_route(ends("19:04"), 10, dep, slack=20) == (T, "全程公車＋步行，會比訂位晚 4 分到（緩衝內）")
    assert check_route(ends("19:21"), 10, dep, slack=20) == (F, "19:21 才到，比訂位的 19:00 晚 21 分")
    assert setting("defaults", "late_max_min") == 5   # 訂位最多晚到 5 分
    assert check_route(route(walk(659)), 10, dep)[0] == T and check_route(route(walk(660)), 10, dep)[0] == F   # 10 分 59 秒算 10 分：大於 10 分才排除
    assert check_route(route(walk(300), end="2026-11-20T19:05:40"), 10, dep, slack=5)[0] == T   # 同理，晚 5 分 40 秒算 5 分
    assert check_route(ends("19:05"), 10, dep, slack=5)[0] == T and check_route(ends("19:06"), 10, dep, slack=5)[0] == F
    assert check_route(ends("18:55"), 10, dep, now=datetime(2026, 11, 20, 18, 40)) == (F, "要 18:30 出發，已經來不及")
    assert check_route(ends("18:55"), 10, dep, now=datetime(2026, 11, 20, 18, 20))[0] == T
    assert combine([T, U, T]) == U and combine([T, U, F]) == F and combine([T, T]) == T  # 有 U 無 F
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
    assert abs(score(1.0, [200, 400], 600, zero) - 0.45) < 1e-9          # 0.5·1 − 0.1·(300/600)
    assert abs(score(1.0, [200, 400], 600, {**zero, "walk": 30}) - 0.30) < 1e-9
    assert abs(score(1.0, [200, 400], 600, {**zero, "walk": 99}) - 0.30) < 1e-9   # 超過尺度上限夾到 1
    assert abs(score(0.0, [0, 0], 600, {"walk": 0, "wait": 15, "ride": 60, "transfers": 1}) + 0.05 + 0.1125) < 1e-9
    # 式 4.2 轉乘：前段抵達 + 轉乘步行 + 緩衝 ≤ 後段發車；次數 ≤ N_max（緩衝與上限在 config.toml [defaults]，暫定，O008）
    assert check_transfers(trip, buffer_min=3, max_transfers=2)[0] == T          # 19:31 走到，+3 = 19:34 ≤ 19:37
    assert check_transfers(trip, buffer_min=7, max_transfers=2)[0] == F          # 19:38 > 19:37 接不上
    assert check_transfers(trip, buffer_min=3, max_transfers=0)[0] == F          # 轉乘 1 次超過上限 0
    assert check_transfers({**trip, "transfers": 0, "sections": trip["sections"][:3]}, 3, 0)[0] == T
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
    assert check_boarding(first, None, dep19, 2, 1)[0] == F                       # 19:09 > 19:07 + 1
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
    # 時間抓大約：早到一點、吃到打烊後一點都算可以，理由寫明；差太多仍不行
    six = datetime(2026, 11, 20, 19, 46)
    assert check_hours([["12:00", "21:00"]], six, 90, slack=20) == (T, "19:46 到、21:16 吃完，比 21:00 打烊晚 16 分（緩衝內），用餐抓短一點")
    assert check_hours([["12:00", "20:55"]], six, 90, slack=20)[0] == F
    assert check_hours([["20:00", "23:00"]], six, 90, slack=20) == (T, "19:46 到，20:00 才開，等 14 分（緩衝內）")
    assert check_hours([["12:00", "21:30"]], six, 90, slack=20)[1] == "19:46 到、21:16 吃完，21:30 打烊前"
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
    assert live(etas, bus="51")["status"] == "沒有即時資料" and live([])["status"] == "沒有即時資料"
    # 兩個人同時查：TDX 呼叫仍一次一個、隔 13 秒，不會一起撞到每分鐘 5 次的上限
    import tdx
    clock, waits = [100.0], []
    turn = tdx.pace(13, now=lambda: clock[0], sleep=waits.append)
    turn(), turn(), turn()
    assert waits == [0, 13, 26]
    clock[0] = 500.0                # 閒置很久後不用等
    turn()
    assert waits[-1] == 0
    # 沒有座標、HERE 也找不到的店：不查公車，交通判 U（不猜位置）
    _, maybe_, _, _ = recommend(args2, [{**shop2("NOXY"), "lat": None, "lng": None}], lambda *a: 1 / 0)
    assert maybe_[0]["checks"]["交通"] == (U, "缺座標，查不到公車")
    bare = {"id": "BARE", "name": "只有店名"}   # 抽取資料只留店名、其他都缺：不能壞，條件都判 U
    _, maybe_, _, _ = recommend(args2, [bare], lambda *a: 1 / 0, hits={"BARE": {"score": 0.5, "quote": ""}})
    assert maybe_[0]["checks"]["預算"][0] == U and maybe_[0]["checks"]["交通"][0] == U
    print("selftest ok")


def main():
    if sys.argv[1:] == ["selftest"]:
        return selftest()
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
