"""推薦 API（FastAPI）：把 core/proto.py 包成 HTTP，給前端呼叫。

    pip install -r requirements.txt
    python server.py              # http://127.0.0.1:8000 ；Swagger 文件 /docs（主機與埠在 .env 的 API_HOST、API_PORT）
    python server.py selftest     # 起一個臨時伺服器，用離線模式打一次，檢查回傳格式

欄位說明看 /docs（由下面的 Pydantic 模型自動產生），補充說明見 docs/API.md。
ponytail: 路由用一般 def（FastAPI 會丟到執行緒池跑），TDX 免費方案每分鐘只能 5 次，
多人同時查會被擋（429）；要多人用時先換付費 TDX 方案或加佇列。
"""
import json
import os
import sys
from datetime import datetime, timedelta
from pathlib import Path
from typing import Annotated, List, Literal, Optional

from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse
from pydantic import BaseModel, ConfigDict, Field, StrictBool, StrictInt, StringConstraints, field_validator, model_validator

HERE = Path(__file__).parent
ROOT = HERE.parent
sys.path[:0] = [str(HERE), str(HERE / "core")]
import agent  # noqa: E402
import explain  # noqa: E402
import parse as parser  # noqa: E402
import proto  # noqa: E402
from settings import setting, system  # noqa: E402

State = Literal["T", "U", "F"]


def data_path():
    """有真實資料（offline-data/2_餐廳抽取.ipynb 產生）就用真實的，否則用原型的示意資料。"""
    real = ROOT / "offline-data" / "restaurants.json"
    return real if real.exists() else HERE / "core" / "restaurants_sample.json"


# ---------- 請求 ----------
class RecommendRequest(BaseModel):
    context: str = Field(min_length=1, description="用餐情境，例如 慶生、約會、朋友聚餐", examples=["慶生"])
    budget: StrictInt = Field(gt=0, description="每人預算（元）", examples=[600])
    dine_at: datetime = Field(description="訂位（用餐）時間 YYYY-MM-DDTHH:MM（台灣時間），出發時間由程式回推；非離線模式須晚於現在", examples=["2026-11-20T19:00"])
    origin: List[float] = Field(min_length=2, max_length=2, description="出發地 [緯度, 經度]，緯度在前", examples=[[24.1372, 120.6869]])
    offline: StrictBool = Field(False, examples=[True], description="true：不查 TDX、馬上回傳，交通是同一份樣本（開發畫面用）")
    meal_min: StrictInt = Field(default_factory=lambda: setting("defaults", "meal_min"), ge=10, le=300, description="用餐分鐘；不填用預設 90", examples=[90])
    walk_min: StrictInt = Field(default_factory=lambda: setting("defaults", "walk_min"), ge=1, le=30, description="單段步行上限分鐘；不填用預設 10", examples=[10])
    recall_k: StrictInt = Field(default_factory=lambda: setting("defaults", "recall_k"), ge=1, le=10, description="先依情境挑幾家再查交通；越多越慢（每家約 13 秒）；不填用預設 5", examples=[5])

    @field_validator("context")
    @classmethod
    def strip_context(cls, v):
        if not v.strip():
            raise ValueError("empty")
        return v.strip()

    @field_validator("origin")
    @classmethod
    def lat_first(cls, v):
        if not (21 < v[0] < 26 and 119 < v[1] < 123):
            raise ValueError("not in Taiwan")
        return v

    @model_validator(mode="after")
    def future_time(self):
        if not self.offline and (getattr(self, "leave_at", None) or self.dine_at).replace(tzinfo=None) <= datetime.now():
            raise ValueError("time in past")
        return self


PrefWord = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=20)]


class AgentRequest(RecommendRequest):
    likes: List[PrefWord] = Field(default_factory=list, max_length=30, description="使用者偏好「喜歡吃」，給 agent 挑候選時參考；不影響判定與排序", examples=[["火鍋"]])
    avoids: List[PrefWord] = Field(default_factory=list, max_length=30, description="使用者偏好「避開」，給 agent 挑候選時參考；不影響判定與排序", examples=[["辣"]])
    planner: Literal["llm", "rule"] = Field("llm", description="llm：Gemini 決定下一步（D019）；rule：固定策略（召回 → 查前 recall_k 家 → 結束），不需要 Gemini")


class RecheckRequest(RecommendRequest):
    leave_at: Optional[datetime] = Field(None, description="有給：改查這個時間出發的公車（當天快到或已過訂位時間）；沒給：依 dine_at 回推")
    id: str = Field(min_length=1, description="餐廳 id（先前推薦結果裡的）", examples=["R1"])
    relevance: float = Field(0, ge=0, le=1, description="先前推薦時的情境分數，只用來算排序分數")


class AnswerRequest(BaseModel):
    text: str = Field(min_length=1, max_length=500, description="使用者的回答（按鈕文字或自己打的字）")
    accept: Optional[StrictBool] = Field(None, description="有 proposal 時：true 同意、false 不同意；沒有 proposal 時不用給")


class ParseRequest(BaseModel):
    text: str = Field(min_length=1, max_length=500, description="使用者的一句需求；回答補問時把回答接在原句後面再送一次",
                      examples=["明天晚上七點跟女友慶生，兩個人預算一千五"])


# 驗證失敗時給使用者看的中文訊息（依欄位）；400 + {"error": ...}，前端可直接顯示
HINTS = {
    "context": "context（用餐情境）必填，例如 \"慶生\"",
    "budget": "budget（每人預算，元）要是正整數",
    "dine_at": "dine_at（訂位時間）格式要像 \"2026-11-20T19:00\"",
    "origin": "origin（出發地）要是 [緯度, 經度]，例如 [24.1372, 120.6869]",
    "offline": "offline 要是 true 或 false",
    "meal_min": "meal_min 要是 10–300 的整數",
    "walk_min": "walk_min 要是 1–30 的整數",
    "likes": "喜歡吃最多 30 個，每個 1–20 字",
    "avoids": "避開最多 30 個，每個 1–20 字",
    "recall_k": "recall_k 要是 1–10 的整數",
    "id": "id（餐廳）必填",
    "relevance": "relevance 要是 0–1",
    "buses": "buses 要有 1–10 條公車，每條要有 bus、from、to",
    "text": "text（需求句子）必填，最多 500 字",
}


# ---------- 回應 ----------
class Check(BaseModel):
    state: State
    reason: str = Field(description="給使用者看的判定理由")


class Location(BaseModel):
    lat: float
    lng: float


class Section(BaseModel):
    model_config = ConfigDict(populate_by_name=True)
    type: Literal["walk", "bus"] | str = Field(description="walk 走路、bus 公車")
    minutes: int
    depart: str
    arrive: str
    from_: Optional[str] = Field(None, alias="from", description="起點名稱（站名）；出發地為 null")
    to: Optional[str] = Field(None, description="終點名稱（站名）；餐廳為 null")
    from_location: Location
    to_location: Location
    bus: Optional[str] = Field(None, description="公車路線號（type=bus 才有）")
    headsign: Optional[str] = Field(None, description="往哪個方向（type=bus 才有）")


class Route(BaseModel):
    leave_by: str = Field(description="建議幾點出門：方案起步時間再早一個上車緩衝")
    depart: str
    arrive: str = Field(description="到店時間")
    travel_min: int
    transfers: int
    fare: Optional[int] = None
    summary: str = Field(description="一句話路線說明，可直接顯示")
    sections: List[Section] = Field(description="依序的每一段；畫地圖用 from_location → to_location 連線")


class Checks(BaseModel):
    budget: Check
    transit: Check = Field(description="步行上限、不含開車、趕得上訂位時間")
    boarding: Check = Field(description="式 4.1：趕得上第一班公車且候車不超過上限（有即時資料用 N1，否則用表定）")
    transfer: Check = Field(description="式 4.2：轉乘次數上限與轉乘緩衝")
    hours: Check


class Restaurant(BaseModel):
    id: str
    name: str
    address: Optional[str] = None
    lat: Optional[float] = Field(None, description="沒有座標（影片沒地址、HERE 也查不到）時是 null，交通判 U")
    lng: Optional[float] = None
    state: State = Field(description="T 全部通過、U 有條件查不到、F 有條件不符合")
    relevance: float = Field(description="情境符合程度 0–1")
    style: Optional[str] = Field(None, description="保守／大膽：AI 挑店時的選擇類型；固定流程為 null")
    score: Optional[float] = Field(None, description="式 4.4 排序分數（情境加分、餐費與交通負擔扣分）；只有全部通過的有，權重為暫定值")
    explanation: Optional[str] = Field(None, description="推薦說明，可直接顯示；只有 recommended 有，其他組是 null")
    explanation_source: Optional[Literal["llm", "template"]] = Field(None, description="llm：Gemini 寫且通過事實查核；template：固定模板（離線、失敗或查核沒過）")
    evidence: Optional[str] = Field(None, description="支持情境的原文引文；開頭【面向｜標籤】可拆成徽章")
    evidence_summary: Optional[str] = Field(None, description="evidence 整理成通順的句子（Gemini 改寫，離線產生）；沒有就 null，顯示原文")
    counter_summaries: List[Optional[str]] = Field(default_factory=list, description="counter_evidence 各筆整理過的內容，順序相同")
    counter_evidence: List[str] = Field(default_factory=list, description="負評（反證）")
    price: Optional[List[int]] = Field(None, description="[最低, 最高]；null 為查不到")
    hours: Optional[List[List[str]]] = Field(None, description="營業時段，可能多段；打烊早於開店表示營業到隔天")
    closed_weekdays: List[int] = Field(default_factory=list, description="公休日，0＝週一、6＝週日")
    checks: Checks
    route: Optional[Route] = Field(None, description="公車方案；查不到時 null（看 checks.transit.reason）")
    sources: List[dict] = Field(default_factory=list, description="資料來源影片")


class RecommendResponse(BaseModel):
    request: dict = Field(description="實際採用的參數（含預設值）")
    recommended: List[Restaurant] = Field(description="推薦，最多 3 間，已排序")
    uncertain: List[Restaurant] = Field(description="有條件查不到，請使用者自行確認；也要顯示")
    rejected: List[Restaurant] = Field(description="有條件不符合")
    notes: List[str] = Field(description="要讓使用者看到的提醒，照原文顯示")
    data: str = Field(description="目前用的餐廳資料檔")


class RecheckResponse(BaseModel):
    item: Restaurant
    options: List[Route] = Field(description="到得了的搭法，每條不同的公車一筆")


class LiveBus(BaseModel):
    model_config = ConfigDict(populate_by_name=True)
    bus: str = Field(min_length=1, max_length=20, description="公車路線號")
    from_: str = Field(alias="from", min_length=1, max_length=50, description="上車站")
    to: str = Field(min_length=1, max_length=50, description="下車站，用來判斷方向")


class LiveRequest(BaseModel):
    buses: List[LiveBus] = Field(min_length=1, max_length=10)


class LiveArrival(LiveBus):
    minutes: Optional[int] = Field(None, description="幾分鐘後到")
    time: Optional[str] = Field(None, description="還沒發車時，下一班的時刻 HH:MM")
    status: Optional[str] = Field(None, description="其他狀況：即將進站、末班車已過、今天沒開、沒有即時資料…")


class LiveResponse(BaseModel):
    updated: str
    buses: List[LiveArrival]


class Step(BaseModel):
    tool: str = Field(description="retrieve_candidates／get_evidence／check_restaurants／ask_user／finish／user_answer")
    args: dict
    result: Optional[dict] = Field(None, description="工具結果（finish 的結果在外層，這裡省略）")
    error: Optional[str] = Field(None, description="違反護欄時的原因；該步沒有執行")


class AgentResponse(BaseModel):
    session_id: str
    status: Literal["asking", "done", "step_limit"] = Field(description="asking：等使用者回答，送 /agent/{session_id}/answer")
    question: Optional[str] = None
    options: List[str] = Field(default_factory=list, description="回答按鈕；有 proposal 時固定為 同意、不要")
    proposal: Optional[dict] = Field(None, description="替代方案 {field, value}；使用者同意後才會套用到需求")
    query: dict = Field(description="目前的需求（同意提議後會變）")
    trace: List[Step] = Field(description="Agent 過程：每一步呼叫的工具、參數與程式判定")
    recommended: List[Restaurant] = Field(default_factory=list)
    uncertain: List[Restaurant] = Field(default_factory=list)
    rejected: List[Restaurant] = Field(default_factory=list)
    notes: List[str] = Field(default_factory=list)


class Question(BaseModel):
    field: str = Field(description="要補的欄位：context、budget、people、dine_at")
    question: str = Field(description="給使用者看的補問")
    suggestion: Optional[str] = Field(None, description="AI 建議的回答（例如 晚上七點）；使用者同意才接回原句重新解析")


class Tags(BaseModel):
    occasions: List[str] = Field(description="場合標籤（DESIGN §9.1）")
    companions: List[str] = Field(description="同行對象標籤")
    aspects: List[str] = Field(description="在意的面向")


class ParseResponse(BaseModel):
    request: dict = Field(description="已確定的 /recommend 欄位（context、budget、dine_at、meal_min 中有確定的才有）；origin 不在這裡，要前端定位")
    tags: Tags
    people: Optional[int] = Field(description="人數；原句推不出來是 null")
    origin_text: Optional[str] = Field(description="原句提到的出發地點，只供提醒")
    questions: List[Question] = Field(description="補問，依序問；空的表示可以直接送 /recommend")
    ready: bool = Field(description="true：request 加上 origin 就能送 /recommend")
    notes: List[str] = Field(description="要讓使用者看到的提醒，例如整團預算換算")


class Health(BaseModel):
    ok: bool
    data: str


class Error(BaseModel):
    error: str


# ---------- 轉換 ----------
def route_json(route):
    sections = []
    for s in route["sections"]:
        sec = {"type": {"transit": "bus", "pedestrian": "walk"}.get(s["type"], s["type"]),
               "minutes": proto.walk_minutes(s) if s["type"] == "pedestrian" else round(s["travelSummary"]["duration"] / 60),
               "depart": s["departure"]["time"], "arrive": s["arrival"]["time"],
               "from": s["departure"]["place"].get("name"), "to": s["arrival"]["place"].get("name"),
               "from_location": s["departure"]["place"]["location"], "to_location": s["arrival"]["place"]["location"]}
        if s["type"] == "transit":
            sec["bus"] = s["transport"].get("name")
            sec["headsign"] = s["transport"].get("headsign")
        sections.append(sec)
    leave = datetime.fromisoformat(route["start_time"]) - timedelta(minutes=setting("defaults", "boarding_buffer_min"))
    return {"leave_by": leave.isoformat(), "depart": route["start_time"], "arrive": route["end_time"],
            "travel_min": round(route["travel_time"] / 60), "transfers": route["transfers"],
            "fare": route.get("total_price"), "summary": proto.describe_route(route), "sections": sections}


def tidy_map(shop):
    """評論原文 → 整理過的內容（reviews_tidy、counter_tidy 的順序和 reviews、counter 相同）；沒有就顯示原文。"""
    return {q: t for k in ("reviews", "counter") for q, t in zip(shop.get(k, []), shop.get(k + "_tidy", []))}


def item_json(x):
    r = x["r"]
    tidy = tidy_map(r)
    keys = {"budget": "預算", "transit": "交通", "boarding": "上車", "transfer": "轉乘", "hours": "營業"}
    checks = {key: dict(zip(("state", "reason"), x["checks"].get(k, (proto.U, "未查核")))) for key, k in keys.items()}
    return {
        "id": r["id"], "name": r["name"], "address": r.get("address"), "lat": r.get("lat"), "lng": r.get("lng"),
        "state": x["state"], "relevance": x["rel"], "style": x.get("style"), "score": x.get("score"),
        "explanation": x.get("explanation"), "explanation_source": x.get("explanation_source"),
        "evidence": x["quote"], "evidence_summary": tidy.get(x["quote"]) or None,
        "counter_summaries": [tidy.get(c) or None for c in r.get("counter", [])],
        "counter_evidence": r.get("counter", []), "price": r.get("price"), "hours": r.get("hours"),
        "closed_weekdays": r.get("closed_weekdays", []), "checks": checks,
        "route": route_json(x["route"]) if x.get("route") else None, "sources": r.get("sources", []),
    }


# ---------- 路由 ----------
app = FastAPI(title="臺中公車餐廳推薦 API",
              description="情境召回 → TDX 公車方案 → T／F／U 查核 → 排序。開發畫面時請在請求加 `\"offline\": true`。")
app.add_middleware(CORSMiddleware, allow_origins=["*"], allow_methods=["*"], allow_headers=["*"])


@app.exception_handler(RequestValidationError)
def bad_request(request: Request, exc: RequestValidationError):
    err = exc.errors()[0]
    field = next((str(p) for p in err["loc"] if p in HINTS), None)
    if field is None and "time in past" in str(err.get("msg")):
        msg = "訂位時間要晚於現在，TDX 不收過去的時間"
    else:
        msg = HINTS.get(field, "請送 JSON 物件，欄位見 /docs")
    return JSONResponse({"error": msg}, status_code=400)


@app.get("/", include_in_schema=False)
def demo():
    return FileResponse(HERE / "demo.html")


@app.get("/health", response_model=Health, summary="確認伺服器活著、目前用哪份資料")
def health():
    return {"ok": True, "data": data_path().relative_to(ROOT).as_posix()}


@app.post("/recommend", response_model=RecommendResponse, response_model_by_alias=True,
          responses={400: {"model": Error, "description": "欄位缺漏或格式錯，error 可直接顯示給使用者"},
                     422: {"description": "不會出現：驗證錯誤一律改回 400"}},
          summary="依情境、預算、訂位時間與出發地推薦餐廳")
def recommend(req: RecommendRequest):
    args = proto_args(req)
    restaurants = json.loads(data_path().read_text(encoding="utf-8"))["restaurants"]
    ok, maybe, no, found = (proto.recommend(args, restaurants, proto.plans_offline) if req.offline
                            else proto.recommend(args, restaurants, proto.plans_online, proto.eta_fetcher()))
    found += explain.explain(ok, req.context, use_llm=not req.offline)   # offline 不呼叫 Gemini，用固定模板
    notes = found + (["offline：所有店套用同一份路線樣本，交通結果不是真的"] if req.offline else []) \
        + ([f"用餐時長未指定，假設 {req.meal_min} 分鐘"] if "meal_min" not in req.model_fields_set else []) \
        + ([] if ok or maybe or no else [f"語料裡沒有提到「{req.context}」的餐廳，換個說法或等語料擴充"])
    return {
        "request": {**req.model_dump(), "dine_at": args.dine_at},
        "recommended": [item_json(x) for x in ok],
        "uncertain": [item_json(x) for x in maybe],
        "rejected": [item_json(x) for x in no],
        "notes": notes,
        "data": data_path().relative_to(ROOT).as_posix(),
    }


@app.post("/recheck", response_model=RecheckResponse, response_model_by_alias=True,
          responses={400: {"model": Error}, 404: {"model": Error}},
          summary="儲存的推薦重查一家店：所有搭得到的公車與全部條件；不呼叫 Gemini")
def recheck(req: RecheckRequest):
    args = proto_args(req)
    dine = datetime.fromisoformat(args.dine_at)
    shops = json.loads(data_path().read_text(encoding="utf-8"))["restaurants"]
    shop = next((r for r in shops if r["id"] == req.id and not r.get("closed")), None)
    if shop is None:
        return JSONResponse({"error": "這家店目前沒有資料或已停業"}, status_code=404)
    shop = proto.nearest_branch(shop, args.origin)
    if not req.offline:
        shop, _ = proto.here_lookup(cache=HERE_CACHE)(shop, dine)
    found = []   # TDX 給的全部搭法：推薦只留一條代表路線，這裡每條都要列

    def plans(origin, r, when, walk):
        leave = req.leave_at and req.leave_at.replace(tzinfo=None)
        routes = (proto.plans_offline(origin, r, when, walk) if req.offline
                  else proto.plans_online(origin, r, leave or when, walk, top=setting("defaults", "recheck_routes"),
                                          by="depart" if leave else "arrival"))
        found.extend([] if isinstance(routes, int) else routes)
        return routes
    ok, maybe, no, _ = proto.recommend(args, [shop], plans, hits={shop["id"]: {"score": req.relevance, "quote": None}})
    return {"item": item_json((ok + maybe + no)[0]), "options": [route_json(r) for r in bus_options(found, None if req.leave_at else dine)]}


def bus_options(routes, dine=None):
    """只留公車＋步行的搭法；同樣的公車、同一個上車站只留一個。dine 有給時，比訂位晚到太多的不列。"""
    out, limit = {}, dine and dine + timedelta(minutes=setting("defaults", "late_max_min"))
    for r in routes:
        if limit and datetime.fromisoformat(r["end_time"]).replace(second=0) > limit:
            continue
        rides = tuple((s["transport"]["name"], s["departure"]["place"].get("name")) for s in r["sections"] if s["type"] == "transit")
        if rides and all(s["type"] in ("transit", "pedestrian") for s in r["sections"]):
            out.setdefault(rides, r)
    return list(out.values())


@app.post("/live", response_model=LiveResponse, response_model_by_alias=True,
          responses={400: {"model": Error}, 502: {"model": Error}},
          summary="每條公車在上車站的即時到站（TDX N1，所有路線一次問完）")
def live(req: LiveRequest):
    names = sorted({b.bus for b in req.buses})
    query = " or ".join("RouteName/Zh_tw eq '" + n.replace("'", "''") + "'" for n in names)
    status, text = proto.tdx_get("/basic/v2/Bus/EstimatedTimeOfArrival/City/Taichung", **{"$filter": query})
    if status != 200:
        return JSONResponse({"error": f"TDX 查詢失敗 HTTP {status}" + ("，超過每分鐘 5 次" if status == 429 else "")}, status_code=502)
    etas, now = json.loads(text), datetime.now()
    buses = [b.model_dump(by_alias=True) for b in req.buses]
    return {"updated": f"{now:%H:%M}", "buses": [{**b, **proto.live_bus(b, etas, now)} for b in buses]}


SESSIONS = {}   # ponytail: 存在記憶體、單一行程；重開伺服器就沒了，多台部署要改放外部儲存


def no_match(s):
    """三組都空 = 召回不到情境相符的店；說清楚是資料裡沒有、所以沒查公車（D002：先找店才查交通）。"""
    path = data_path()
    kind = "示意資料" if path.parent.name == "core" else "影片抽取的資料"
    return (f"資料裡沒有和「{s.query['context']}」相符的餐廳，所以沒有查公車（要先找到店才查交通）。"
            f"目前用的是{kind}（{path.relative_to(ROOT).as_posix()}，共 {len(s.restaurants)} 家）")


def agent_json(session_id, s, out, offline):
    done = out["status"] != "asking"
    found = explain.explain(out["recommended"], s.query["context"], use_llm=not offline) if done else []
    return {
        "session_id": session_id, "status": out["status"],
        "question": out.get("question"), "options": out.get("options", []), "proposal": out.get("proposal"),
        "query": s.query,
        "trace": [{k: v for k, v in t.items() if k != "_model" and not (k == "result" and t["tool"] == "finish")}
                  for t in out["trace"]],
        **({k: [item_json(x) for x in out[k]] for k in ("recommended", "uncertain", "rejected")} if done else {}),
        "notes": found + (["offline：所有店套用同一份路線樣本，交通結果不是真的"] if offline else [])
                 + ([no_match(s)] if done and not any(out[k] for k in ("recommended", "uncertain", "rejected")) else []),
    }


HERE_CACHE = {}   # 店家資料（HERE）查過就留著，同一家不重查；重開後端才清掉


@app.post("/agent", response_model=AgentResponse, responses={400: {"model": Error}, 502: {"model": Error}},
          summary="選餐 agent：Gemini 決定查哪些店、要不要提替代方案；判定與排序由程式產生（D019）")
def agent_start(req: AgentRequest):
    import uuid
    args = proto_args(req)
    query = {k: getattr(args, k) for k in ("context", "budget", "dine_at", "origin", "walk", "meal")}
    if req.likes or req.avoids:
        query.update(likes=req.likes, avoids=req.avoids)
    restaurants = json.loads(data_path().read_text(encoding="utf-8"))["restaurants"]
    pick = "retrieval" if req.planner == "rule" else "llm"   # 固定策略用關鍵字檢索（對照組），Gemini 自己讀評論挑
    s = (agent.Session(query, restaurants, proto.plans_offline, selection=pick) if req.offline
         else agent.Session(query, restaurants, proto.plans_online, proto.eta_fetcher(), now=datetime.now(),
                            lookup=proto.here_lookup(cache=HERE_CACHE), selection=pick))
    llm = agent.rule_llm(req.recall_k) if req.planner == "rule" else agent.gemini_llm(query)
    session_id = uuid.uuid4().hex
    SESSIONS[session_id] = (s, llm, req.offline)
    return run_agent(session_id)


@app.post("/agent/{session_id}/answer", response_model=AgentResponse,
          responses={404: {"model": Error}, 502: {"model": Error}}, summary="回答 agent 的問題後繼續")
def agent_answer(session_id: str, req: AnswerRequest):
    if session_id not in SESSIONS:
        return JSONResponse({"error": "找不到這次對話（可能伺服器重開過），請重新開始"}, status_code=404)
    SESSIONS[session_id][0].answer(req.text, req.accept)
    return run_agent(session_id)


def run_agent(session_id):
    s, llm, offline = SESSIONS[session_id]
    try:
        out = s.run(llm)
    except Exception as e:
        return JSONResponse({"error": f"agent 執行失敗（{parser.gemini_error(e)}），可改用固定流程 /recommend"}, status_code=502)
    return agent_json(session_id, s, out, offline)


@app.post("/parse", response_model=ParseResponse,
          responses={400: {"model": Error, "description": "text 缺漏或太長"},
                     502: {"model": Error, "description": "Gemini 忙線或失敗；請使用者稍後再試或直接填表單"},
                     503: {"model": Error, "description": "伺服器沒設定 GEMINI_API_KEY"},
                     422: {"description": "不會出現：驗證錯誤一律改回 400"}},
          summary="把一句需求解析成 /recommend 的欄位，缺的列成補問（Gemini）")
def parse_text(req: ParseRequest):
    if not os.environ.get("GEMINI_API_KEY"):
        return JSONResponse({"error": "伺服器沒設定 GEMINI_API_KEY，請直接填表單"}, status_code=503)
    try:
        return parser.parse(req.text)
    except Exception as e:
        return JSONResponse({"error": f"需求解析失敗（{parser.gemini_error(e)}），請稍後再試或直接填表單"}, status_code=502)


def proto_args(req):
    from types import SimpleNamespace
    return SimpleNamespace(context=req.context, budget=req.budget,
                           dine_at=req.dine_at.replace(tzinfo=None).isoformat(timespec="minutes"),
                           origin=f"{req.origin[0]},{req.origin[1]}",
                           meal=req.meal_min, walk=req.walk_min, k=req.recall_k)


# ---------- 自我檢查 ----------
def selftest():
    import threading
    import time
    import urllib.error
    import urllib.request

    import uvicorn
    global data_path
    data_path = lambda: HERE / "core" / "restaurants_sample.json"  # 固定用示意資料，結果才可預期
    os.environ["RETRIEVAL_METHOD"] = "bm25"   # 召回固定用 bm25：不呼叫 Gemini，結果才可預期
    server = uvicorn.Server(uvicorn.Config(app, host="127.0.0.1", port=8765, log_level="warning"))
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
        assert -1 <= x["score"] <= 1   # 式 4.4：加分項減扣分項，權重和為 1，可能為負
        assert x["explanation_source"] == "template" and x["explanation"].startswith(x["name"])   # offline → 模板
        assert "from" in x["route"]["sections"][1] and x["route"]["sections"][1]["bus"]   # 欄位名是 from，不是 from_
    assert res["request"]["origin"] == [24.1372, 120.6869] and res["request"]["meal_min"] == 90
    assert "假設 90 分鐘" in " ".join(res["notes"])
    assert post({**good, "budget": "600"}) == (400, {"error": HINTS["budget"]})
    assert post({**good, "origin": [120.68, 24.13]}) == (400, {"error": HINTS["origin"]})   # 經緯度寫反
    assert "晚於現在" in post({**good, "offline": False, "dine_at": "2020-01-01T10:00"})[1]["error"]
    assert "沒有提到" in post({**good, "context": "火星料理"})[1]["notes"][-1]
    # /parse：不打 Gemini，換成假的解析結果，只測路由、驗證與回傳格式
    fake = parser.Parsed(context="慶生", context_quote="慶生", budget_amount=600, budget_scope="每人", budget_quote="600")
    parser.parse = lambda text: parser.finish(fake, text, datetime(2026, 11, 19, 15, 0))
    os.environ.setdefault("GEMINI_API_KEY", "selftest")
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
    assert item_json(x)["evidence_summary"] == "整理過" and item_json(x)["counter_summaries"] == ["整理過", None, None]
    # /recheck：儲存的推薦當天重查一家店的交通；不呼叫 Gemini
    status, re1 = post_to("/recheck", {**good, "id": res["recommended"][0]["id"], "relevance": 0.8})
    assert status == 200 and "realtime" not in re1, re1
    assert post_to("/recheck", {**good, "offline": False, "id": "nope", "dine_at": "2020-01-01T10:00", "leave_at": "2099-01-01T10:00"})[0] == 404   # 訂位時間過了也能查現在出發
    o1 = re1["options"][0]
    ride = lambda bus, end: {"end_time": f"2026-11-20T{end}:00", "sections": [{"type": "transit", "transport": {"name": bus}, "departure": {"place": {}}}]}
    two, seven = [ride("1", "19:05"), ride("2", "19:06")], datetime(2026, 11, 20, 19, 0)
    assert bus_options(two, seven) == two[:1] and bus_options(two) == two      # 晚到超過 5 分的不列
    assert datetime.fromisoformat(o1["depart"]) - datetime.fromisoformat(o1["leave_by"]) == timedelta(minutes=setting("defaults", "boarding_buffer_min"))
    assert re1["options"] and re1["options"][0]["sections"][1]["bus"], re1      # 到得了的搭法
    assert re1["item"]["route"] and re1["item"]["checks"]["transit"]["state"] == "T" and re1["item"]["relevance"] == 0.8
    assert post_to("/recheck", {**good, "id": "nope"}) == (404, {"error": "這家店目前沒有資料或已停業"})
    assert post_to("/recheck", good) == (400, {"error": HINTS["id"]})
    # /live：每條公車的即時到站（換成假的 TDX）；一次問完所有路線
    asked = []
    eta = {"RouteName": {"Zh_tw": "89"}, "StopName": {"Zh_tw": "車站"}, "Direction": 0, "StopSequence": 1, "StopStatus": 1,
           "NextBusTime": "2026-12-10T18:30:00+08:00", "SrcUpdateTime": "2026-12-10T18:00:00+08:00"}
    proto.tdx_get = lambda path, **q: asked.append((path, q)) or (200, json.dumps([eta]))
    buses = [{"bus": "89", "from": "車站", "to": "郵局"}, {"bus": "O'1", "from": "車站", "to": "郵局"}]
    status, lv = post_to("/live", {"buses": buses})
    assert status == 200 and lv["buses"][0] == {**buses[0], "minutes": None, "time": "18:30", "status": None}, lv
    assert lv["buses"][1]["status"] == "沒有即時資料" and len(lv["updated"]) == 5
    assert len(asked) == 1 and "RouteName/Zh_tw eq 'O''1'" in asked[0][1]["$filter"], asked
    proto.tdx_get = lambda path, **q: (429, "")
    assert post_to("/live", {"buses": buses})[0] == 502
    assert post_to("/live", {"buses": []})[0] == 400
    # /agent 問問題 → /agent/{id}/answer 回答（換成寫好劇本的假模型，不打 Gemini）
    script = iter([{"tool": "retrieve_candidates", "args": {}},
                   {"tool": "ask_user", "args": {"question": "改 19:15？", "proposal": {"field": "dine_at", "value": "2026-11-20T19:15"}}},
                   {"tool": "retrieve_candidates", "args": {}},
                   {"tool": "check_restaurants", "args": {"picks": [{"id": "R1", "fit": "高", "quote": "包廂很適合慶生", "style": "大膽"}]}},
                   {"tool": "finish", "args": {}}])
    agent.gemini_llm = lambda query: (lambda trace: next(script))
    status, ag = post_to("/agent", good)
    assert status == 200 and ag["status"] == "asking" and ag["options"] == ["同意", "不要"], ag
    assert ag["proposal"] == {"field": "dine_at", "value": "2026-11-20T19:15"}
    status, ag2 = post_to(f"/agent/{ag['session_id']}/answer", {"text": "同意", "accept": True})
    assert status == 200 and ag2["status"] == "done" and ag2["query"]["dine_at"] == "2026-11-20T19:15", ag2
    assert [x["style"] for g in ("recommended", "uncertain", "rejected") for x in ag2[g]] == ["大膽"]   # 畫面要標出保守／大膽
    assert post_to("/agent/nope/answer", {"text": "x"})[0] == 404
    # 抽取資料可能保留沒有座標的店（等 HERE 補）：離線查不到也不能壞，交通判 U
    real_path = data_path
    shops = json.loads(real_path().read_text(encoding="utf-8"))["restaurants"]
    tmp = HERE / "_selftest_restaurants.json"
    tmp.write_text(json.dumps({"restaurants": [{k: v for k, v in r.items() if k not in ("lat", "lng")} if r["id"] == "R1" else r
                                               for r in shops]}, ensure_ascii=False), encoding="utf-8")
    globals()["data_path"] = lambda: tmp
    try:
        status, ag = post_to("/agent", {**good, "planner": "rule"})
        r1 = next(x for g in ("recommended", "uncertain", "rejected") for x in ag[g] if x["id"] == "R1")
        assert status == 200 and r1["state"] == "U" and r1["lat"] is None and r1["checks"]["transit"]["reason"] == "缺座標，查不到公車", r1
    finally:
        globals()["data_path"] = real_path
        tmp.unlink()
    # 找不到情境相符的店：說清楚是資料裡沒有、所以沒查公車，並說明用的是哪份資料
    status, ag = post_to("/agent", {**good, "context": "咖啡廳", "planner": "rule"})
    assert status == 200 and not ag["recommended"] and not ag["rejected"], ag
    assert "沒有和「咖啡廳」相符的餐廳" in ag["notes"][-1] and "沒有查公車" in ag["notes"][-1], ag["notes"]
    assert f"共 {len(json.loads(data_path().read_text(encoding='utf-8'))['restaurants'])} 家" in ag["notes"][-1]
    with urllib.request.urlopen(base + "/health") as r:
        assert json.load(r)["ok"]
    with urllib.request.urlopen(base + "/openapi.json") as r:
        assert "/recommend" in json.load(r)["paths"]
    server.should_exit = True
    print(f"api selftest ok（推薦 {len(res['recommended'])}、不確定 {len(res['uncertain'])}、不通過 {len(res['rejected'])}）")


if __name__ == "__main__":
    if sys.argv[1:] == ["selftest"]:
        selftest()
    else:
        import uvicorn
        host, port = system("API_HOST", "127.0.0.1"), system("API_PORT", 8000)   # 部署時 API_HOST=0.0.0.0
        print(f"推薦 API：http://{host}:{port}  （示範頁 /、Swagger 文件 /docs）")
        print(f"資料：{data_path().relative_to(ROOT).as_posix()}；Ctrl+C 停止")
        uvicorn.run(app, host=host, port=port)
