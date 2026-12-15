"""推薦 API（FastAPI）：把 core/proto.py 包成 HTTP，給前端呼叫。

    pip install -r requirements.txt
    python server.py              # http://127.0.0.1:8000 ；Swagger 文件 /docs（主機與埠在 .env 的 API_HOST、API_PORT）

欄位說明看 /docs（由下面的 Pydantic 模型自動產生），補充說明見 docs/開發說明.md。
ponytail: 路由用一般 def（FastAPI 會丟到執行緒池跑），TDX 免費方案每分鐘只能 5 次，
多人同時查會被擋（429）；要多人用時先換付費 TDX 方案或加佇列。
"""
import json
import re
import sys
from datetime import datetime, timedelta
from functools import cache
from pathlib import Path
from typing import Annotated, List, Literal, Optional

from fastapi import FastAPI, Query, Request
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse, Response
from pydantic import BaseModel, ConfigDict, Field, StrictBool, StrictInt, StringConstraints, field_validator, model_validator

HERE = Path(__file__).parent
ROOT = HERE.parent
sys.path[:0] = [str(HERE), str(HERE / "core")]
import agent  # noqa: E402
import explain  # noqa: E402
import graph  # noqa: E402
import parse as parser  # noqa: E402
import proto  # noqa: E402
import recordings  # noqa: E402
from settings import GeminiUser, gemini_user, has_gemini_key, setting, system  # noqa: E402

State = Literal["T", "U", "F"]


def data_path():
    """有真實資料（offline-data/2_餐廳抽取.ipynb 產生）就用真實的，否則用原型的示意資料。"""
    real = ROOT / "offline-data" / "restaurants.json"
    return real if real.exists() else HERE / "core" / "restaurants_sample.json"


def load_shops(origin, offline=False):
    """這次查詢用的店 → (資料來源, 店家清單, {店家編號: 直達公車})。先讀 Neo4j，連不上才讀 JSON；離線模式只讀 JSON。"""
    at = tuple(float(x) for x in origin.split(","))
    if not offline and (found := graph.around(at)):
        return found
    path = data_path()
    shops = json.loads(path.read_text(encoding="utf-8"))["restaurants"]
    return path.relative_to(ROOT).as_posix(), shops, {} if offline else graph.rides_backup(at)


# ---------- 請求 ----------
class RecommendRequest(BaseModel):
    context: str = Field(min_length=1, description="用餐情境，例如 慶生、約會、朋友聚餐", examples=["慶生"])
    budget: Optional[Annotated[StrictInt, Field(gt=0)]] = Field(description="每人預算（元）；null 表示不限預算，一定要給", examples=[600])
    dine_at: datetime = Field(description="訂位（用餐）時間 YYYY-MM-DDTHH:MM（台灣時間），出發時間由程式回推；非離線模式須晚於現在", examples=["2026-11-20T19:00"])
    origin: List[float] = Field(min_length=2, max_length=2, description="出發地 [緯度, 經度]，緯度在前", examples=[[24.1372, 120.6869]])
    offline: StrictBool = Field(False, examples=[True], description="true：不查 TDX、馬上回傳，交通是同一份樣本（開發畫面用）")
    meal_min: StrictInt = Field(default_factory=lambda: setting("defaults", "meal_min"), ge=10, le=300, description="用餐分鐘；不填用預設 90", examples=[90])
    walk_min: StrictInt = Field(default_factory=lambda: setting("defaults", "walk_min"), ge=1, le=30, description="單段步行上限分鐘；不填用預設 10", examples=[10])
    leave_at: Optional[datetime] = Field(None, description="有給：查這個時間出發的公車（現在就走），不看 dine_at 來不來得及；沒給：依 dine_at 回推")
    recall_k: StrictInt = Field(default_factory=lambda: setting("defaults", "recall_k"), ge=1, le=10, description="先依情境挑幾家再查交通；越多越慢（TDX 每分鐘 5 次）；不填用預設 5", examples=[5])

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
        if not self.offline and (self.leave_at or self.dine_at).replace(tzinfo=None) <= datetime.now():
            raise ValueError("time in past")
        return self


PrefWord = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=20)]


class AgentRequest(RecommendRequest):
    likes: List[PrefWord] = Field(default_factory=list, max_length=30, description="使用者偏好「喜歡吃」，給 agent 挑候選時參考；不影響判定與排序", examples=[["火鍋"]])
    avoids: List[PrefWord] = Field(default_factory=list, max_length=30, description="使用者偏好「避開」，給 agent 挑候選時參考；不影響判定與排序", examples=[["辣"]])
    cap_only: StrictBool = Field(False, description="true：預算只當上限，不偏好價格接近預算的店（首頁「幫我找一間」用）")
    planner: Literal["llm", "rule"] = Field("llm", description="llm：Gemini 決定下一步（D019）；rule：固定策略（召回 → 查前 recall_k 家 → 結束），不需要 Gemini")


class RecheckRequest(RecommendRequest):
    id: str = Field(min_length=1, description="餐廳 id（先前推薦結果裡的）", examples=["R1"])
    relevance: float = Field(0, ge=0, le=1, description="先前推薦時的情境分數，只用來算排序分數")
    to: Optional[List[float]] = Field(None, min_length=2, max_length=2, description="有給：目的地是這個地點 [緯度, 經度]，不是店家（追蹤公車自己搜尋的目的地）")
    to_name: str = Field("目的地", max_length=100, description="to 的名稱")


class AnswerRequest(BaseModel):
    text: str = Field(min_length=1, max_length=500, description="使用者的回答（按鈕文字或自己打的字）")
    accept: Optional[StrictBool] = Field(None, description="有 proposal 時：true 同意、false 不同意；沒有 proposal 時不用給")


class ParseRequest(BaseModel):
    text: str = Field(min_length=1, max_length=500, description="使用者的一句需求；回答補問時把回答接在原句後面再送一次",
                      examples=["明天晚上七點跟女友慶生，兩個人預算一千五"])


# 驗證失敗時給使用者看的中文訊息（依欄位）；400 + {"error": ...}，前端可直接顯示
HINTS = {
    "context": "context（用餐情境）必填，例如 \"慶生\"",
    "budget": "budget（每人預算，元）要是正整數，不限預算給 null",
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
    arrive: str = Field(description="抵達時間")
    travel_min: int
    transfers: int
    fare: Optional[int] = None
    summary: str = Field(description="一句話路線說明，可直接顯示")
    sections: List[Section] = Field(description="依序的每一段；畫地圖用 from_location → to_location 連線")


class Checks(BaseModel):
    context: Optional[Check] = Field(None, description="驗證 agent（AI）判斷情境是否符合；固定流程與離線模式沒有，為 null")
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
    state: State = Field(description="T 通過（加權分數過門檻，D033）、U 查不到的太多、F 有條件不符合")
    relevance: float = Field(description="情境符合程度 0–1")
    style: Optional[str] = Field(None, description="保守／大膽：AI 挑店時的選擇類型；固定流程為 null")
    score: Optional[float] = Field(None, description="式 4.4 排序分數（情境加分、餐費與交通負擔扣分）；只有通過的有，權重為暫定值")
    boarding_basis: Optional[Literal["timetable", "live"]] = Field(None, description="上車判定的依據：timetable 班表、live 即時到站；沒查或不用搭公車是 null")
    explanation: Optional[str] = Field(None, description="推薦說明，可直接顯示；只有 recommended 有，其他組是 null")
    explanation_source: Optional[Literal["llm", "template"]] = Field(None, description="llm：Gemini 寫且通過事實查核；template：固定模板（離線、失敗或查核沒過）")
    evidence: Optional[str] = Field(None, description="支持情境的原文引文；開頭【面向｜標籤】可拆成徽章")
    evidence_summary: Optional[str] = Field(None, description="evidence 整理成通順的句子（Gemini 改寫，離線產生）；沒有就 null，顯示原文")
    counter_summaries: List[Optional[str]] = Field(default_factory=list, description="counter_evidence 各筆整理過的內容，順序相同")
    counter_evidence: List[str] = Field(default_factory=list, description="反面的評論")
    neutral_summaries: List[Optional[str]] = Field(default_factory=list, description="neutral_evidence 各筆整理過的內容，順序相同")
    neutral_evidence: List[str] = Field(default_factory=list, description="中立的評論，例如要提早訂位")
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
    plate: Optional[str] = Field(None, max_length=20, description="請求：已經搭上的車牌（會回 ride_minutes）；回應：下一班到上車站的車牌")


class LiveRequest(BaseModel):
    buses: List[LiveBus] = Field(min_length=1, max_length=100)


class LiveArrival(LiveBus):
    minutes: Optional[int] = Field(None, description="幾分鐘後到")
    arrivals: List[dict] = Field(default_factory=list, description="接下來每一班：plate、minutes（到上車站）、to_minutes（那台車到下車站，不知道是 null）")
    line: Optional[dict] = Field(None, description="上車站到下車站：plate 那台車、at 它下一個要到第幾站（負的＝還差幾站到上車站）、stops 每站的 name 與 minutes；TDX 沒資料是 null")
    ride_minutes: Optional[int] = Field(None, description="搭上的那台車幾分鐘後到下車站；沒選車牌或 TDX 沒資料是 null")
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
    blocked: Optional[str] = Field(None, description="需求太奇怪（不存在的料理、不是在找餐廳）時給使用者看的話；有值就不要往下推薦，請使用者改")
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
    """評論原文 → 整理過的內容（reviews_tidy、counter_tidy、neutral_tidy 的順序和原文相同）；沒有就顯示原文。"""
    return {q: t for k in proto.GROUPS.values() for q, t in zip(shop.get(k, []), shop.get(k + "_tidy", []))}


def item_json(x):
    r = x["r"]
    tidy = tidy_map(r)
    keys = {"context": "情境", "budget": "預算", "transit": "交通", "boarding": "上車", "transfer": "轉乘", "hours": "營業"}
    checks = {key: dict(zip(("state", "reason"), x["checks"].get(k, (proto.U, "未查核")))) for key, k in keys.items() if k != "情境" or k in x["checks"]}
    return {
        "id": r["id"], "name": r["name"], "address": r.get("address"), "lat": r.get("lat"), "lng": r.get("lng"),
        "state": x["state"], "relevance": x["rel"], "style": x.get("style"), "score": x.get("score"), "boarding_basis": x.get("basis"),
        "explanation": x.get("explanation"), "explanation_source": x.get("explanation_source"),
        "evidence": x["quote"], "evidence_summary": tidy.get(x["quote"]) or None,
        "counter_summaries": [tidy.get(c) or None for c in r.get("counter", [])],
        "counter_evidence": r.get("counter", []),
        "neutral_summaries": [tidy.get(c) or None for c in r.get("neutral", [])], "neutral_evidence": r.get("neutral", []), "price": r.get("price"), "hours": r.get("hours"),
        "closed_weekdays": r.get("closed_weekdays", []), "checks": checks,
        "route": route_json(x["route"]) if x.get("route") else None, "sources": r.get("sources", []),
    }


# ---------- 路由 ----------
app = FastAPI(title="臺中公車餐廳推薦 API",
              description="情境召回 → TDX 公車方案 → T／F／U 查核 → 排序。開發畫面時請在請求加 `\"offline\": true`。")


@app.middleware("http")   # 要寫在 CORS 前面：後加的在外層，重播的回應才會帶 CORS 標頭
async def tape(request: Request, call_next):
    """MOCK=true 或網址在 /demo/ 底下：請求一律由錄音回答，不進路由，所以不會連 Gemini 與 TDX。RECORD=true：照常回答並錄下來。"""
    path = request.url.path
    demo = path.startswith("/demo/")
    if demo:
        request.scope["path"] = path = path.removeprefix("/demo")
    request.state.demo = demo
    request.state.mode = mode = "mock" if demo else recordings.mode()
    if mode != "mock":
        model = request.headers.get("x-gemini-model", "")
        if model and model not in setting("gemini", "choices"):
            return JSONResponse({"error": "不能用這個 Gemini 模型，請在「我的偏好」重新選"}, status_code=400)
        gemini_user.set(GeminiUser(request.headers.get("x-gemini-key", "").strip(), model))   # 放標頭：內容會被錄音存檔，標頭不會
    if request.method != "POST" or mode == "real" or (mode == "record" and not recordings.PATHS.fullmatch(path)):
        return await call_next(request)
    raw = await request.body()
    try:
        body = json.loads(raw)
    except ValueError:
        body = None
    if not isinstance(body, dict):
        return JSONResponse({"error": "請送 JSON 物件，欄位見 /docs"}, status_code=400)
    if mode == "mock":
        hit = recordings.replay(path, body)
        return JSONResponse(hit) if hit else JSONResponse({"error": recordings.NOT_RECORDED}, status_code=404)
    response = await call_next(request)
    data = b"".join([chunk async for chunk in response.body_iterator])
    if response.status_code == 200:
        recordings.save(path, body, json.loads(data))
    return Response(data, response.status_code, dict(response.headers))


def web_origins(patterns):
    """允許呼叫 API 的網站（正規式）：本機任何埠，加上 WEB_ORIGINS 列的網址（逗號分隔，* 代表一段會變的字，例如 Vercel 預覽網址）。"""
    listed = [re.escape(p.strip().rstrip("/")).replace(r"\*", "[a-z0-9-]+") for p in patterns.split(",") if p.strip()]
    return "|".join([r"http://(localhost|127\.0\.0\.1)(:\d+)?", *listed])


app.add_middleware(CORSMiddleware, allow_origin_regex=web_origins(system("WEB_ORIGINS", "")), allow_methods=["*"], allow_headers=["*"])


@app.exception_handler(RequestValidationError)
def bad_request(request: Request, exc: RequestValidationError):
    err = exc.errors()[0]
    field = next((str(p) for p in err["loc"] if p in HINTS), None)
    if field is None and "time in past" in str(err.get("msg")):
        msg = "訂位時間要晚於現在，TDX 不收過去的時間"
    else:
        msg = HINTS.get(field, "請送 JSON 物件，欄位見 /docs")
    return JSONResponse({"error": msg}, status_code=400)


@app.get("/health", response_model=Health, summary="確認伺服器活著、目前用哪份資料")
def health():
    return {"ok": True, "data": data_path().relative_to(ROOT).as_posix()}


@app.get("/models", summary="使用者可以選的 Gemini 模型（config.toml [gemini] choices）")
def models():
    return {"models": [{"id": k, "label": v} for k, v in setting("gemini", "choices").items()], "default": setting("gemini", "model")}


@app.get("/examples", summary="範例句；MOCK=true 或 /demo 時只有錄好回應的")
def examples(request: Request):
    return {"sentences": recordings.examples(request.state.mode)}


@app.post("/recommend", response_model=RecommendResponse, response_model_by_alias=True,
          responses={400: {"model": Error, "description": "欄位缺漏或格式錯，error 可直接顯示給使用者"},
                     422: {"description": "不會出現：驗證錯誤一律改回 400"}},
          summary="依情境、預算、訂位時間與出發地推薦餐廳")
def recommend(req: RecommendRequest):
    args = proto_args(req)
    source, restaurants, _ = load_shops(args.origin, req.offline)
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
        "data": source,
    }


@app.post("/recheck", response_model=RecheckResponse, response_model_by_alias=True,
          responses={400: {"model": Error}, 404: {"model": Error}},
          summary="儲存的推薦重查一家店：所有搭得到的公車與全部條件；不呼叫 Gemini")
def recheck(req: RecheckRequest):
    args = proto_args(req)
    dine = datetime.fromisoformat(args.dine_at)
    if not req.offline:
        import tdx  # 延後載入：offline 不需要金鑰
        tdx.spare.set(1)   # 路線規劃要查好幾次：留一個名額給即時到站
    if req.to:
        shop = {"id": req.id, "name": req.to_name, "lat": req.to[0], "lng": req.to[1]}
    else:
        _, shops, _ = load_shops(args.origin, req.offline)
        shop = next((r for r in shops if r["id"] == req.id and not r.get("closed")), None)
    if shop is None:
        return JSONResponse({"error": "這家店目前沒有資料或已停業"}, status_code=404)
    shop = proto.nearest_branch(shop, args.origin)
    if not (req.offline or req.to):
        shop, _ = proto.here_lookup(cache=HERE_CACHE)(shop, dine)
    found = []   # TDX 給的全部搭法：推薦只留一條代表路線，這裡每條都要列

    def plans(origin, r, when, walk, by="arrival"):
        routes = (proto.plans_offline(origin, r, when, walk, by=by) if req.offline
                  else proto.plans_online(origin, r, when, walk, top=setting("defaults", "recheck_routes"), by=by))
        found.extend([] if isinstance(routes, int) else routes)
        return routes
    ok, maybe, no, _ = proto.recommend(args, [shop], plans, hits={shop["id"]: {"score": req.relevance, "quote": None}})
    if not found and shop.get("lat") is not None:   # 因為沒開或超出預算而沒查公車：使用者要看的是公車，照樣查
        leave = req.leave_at and req.leave_at.replace(tzinfo=None)
        plans(args.origin, shop, leave or dine, args.walk, by="depart" if leave else "arrival")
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
    # 一次問完：已經上車的要整條路線的站序；還沒上車的只問上下車那兩站，經過的每一路車都會回
    either = lambda field, names: [f"{field} eq '" + n.replace("'", "''") + "'" for n in sorted(names)]
    query = " or ".join(either("RouteName/Zh_tw", {b.bus for b in req.buses if b.plate}) + either("StopName/Zh_tw", {n for b in req.buses if not b.plate for n in (b.from_, b.to)}))
    status, text = proto.tdx_get("/basic/v2/Bus/EstimatedTimeOfArrival/City/Taichung", **{"$filter": query})
    if status != 200:
        return JSONResponse({"error": f"TDX 查詢失敗 HTTP {status}" + ("，超過每分鐘 5 次" if status == 429 else "")}, status_code=502)
    etas, now = json.loads(text), datetime.now()
    buses = [b.model_dump(by_alias=True) for b in req.buses]
    return {"updated": f"{now:%H:%M}", "buses": [{**b, **proto.live_bus(b, etas, now), "plate": proto.plate_at(b, etas, now), "line": b["plate"] and proto.stop_line(b, etas, now, b["plate"]), "arrivals": proto.arrivals(b, etas, now),
                                              "ride_minutes": b["plate"] and proto.ride_minutes(b, etas, now, b["plate"])} for b in buses]}


@app.get("/near_bus", responses={502: {"model": Error}}, summary="使用者說搭了哪路車：那路車離使用者最近的幾台（TDX 公車 GPS），用來判斷搭上的是哪一台")
def near_bus(bus: str = Query(min_length=1, max_length=20), lat: float = Query(ge=-90, le=90), lng: float = Query(ge=-180, le=180)):
    status, text = proto.tdx_get(f"/basic/v2/Bus/RealTimeByFrequency/City/Taichung/{bus}")
    if status != 200:
        return JSONResponse({"error": f"TDX 查詢失敗 HTTP {status}" + ("，超過每分鐘 5 次" if status == 429 else "")}, status_code=502)
    return {"buses": proto.near_buses(json.loads(text), (lat, lng), datetime.now())[:3]}


@app.get("/direct", summary="從這裡走得到的站，搭一班車就到目的地的公車（知識圖譜的路網，不呼叫 TDX）")
def direct(lat: float, lng: float, to_lat: float, to_lng: float, walk: int = Query(10, ge=1, le=60),
           from_walk: int | None = Query(None, ge=1, le=60)):
    meters = lambda minutes: minutes and minutes * setting("graph", "walk_m_per_min") / setting("graph", "detour")
    return {"rides": proto.direct_rides(bus_network(), (lat, lng), (to_lat, to_lng), meters(walk), meters(from_walk))}


@app.get("/shops", summary="用店名找店（追蹤公車搜尋目的地用），最多 5 家")
def find_shops(q: str = Query(min_length=1, max_length=50)):
    shops = json.loads(data_path().read_text(encoding="utf-8"))["restaurants"]
    found = [r for r in shops if q.strip().lower() in r["name"].lower() and not r.get("closed")]
    return {"shops": [{"id": r["id"], "name": r["name"], "address": r.get("address"), "lat": r.get("lat"), "lng": r.get("lng")} for r in found[:5]]}


@app.get("/stations", summary="用站名找公車站牌（追蹤公車搜尋起訖點用），最多 5 個（離線路網，不呼叫 TDX）")
def stations(q: str = Query(min_length=1, max_length=50)):
    return {"stations": proto.find_stations(bus_network(), q)}


@app.get("/stops", summary="這路車從上車站到下車站經過哪些站（stops），和同一段路也能搭的其他公車（others）（離線路網，不呼叫 TDX）")
def stops(bus: str = Query(max_length=20), from_: str = Query(alias="from", max_length=50), to: str = Query(max_length=50),
          shop_lat: Optional[float] = None, shop_lng: Optional[float] = None, walk: int = Query(10, ge=1, le=60)):
    net = bus_network()
    shop = (shop_lat, shop_lng) if shop_lat is not None and shop_lng is not None else None
    return {"stops": proto.stops_between(net, bus, from_, to),
            "points": [{"lat": s["lat"], "lng": s["lng"]} for s in proto.stops_on(net, bus, from_, to)],
            "others": proto.direct_buses(net, bus, from_, to, shop, walk * setting("graph", "walk_m_per_min") / setting("graph", "detour"))}


@cache
def bus_network():
    """公車路網，只留市區公車和幹線（公路客運、觀光公車都不用）。"""
    net = json.loads((ROOT / "offline-data" / "bus_network.json").read_text(encoding="utf-8"))
    return {**net, "routes": [r for r in net["routes"] if proto.city_bus(r["name"])]}


SESSIONS = {}   # ponytail: 存在記憶體、單一行程；重開伺服器就沒了，多台部署要改放外部儲存


def no_match(s):
    """三組都空 = 召回不到情境相符的店；說清楚是資料裡沒有、所以沒查公車（D002：先找店才查交通）。"""
    kind = "示意資料" if s.source.startswith("api/core/") else "影片抽取的資料"
    return (f"資料裡沒有和「{s.query['context']}」相符的餐廳，所以沒有查公車（要先找到餐廳才查交通）。"
            f"目前用的是{kind}（{s.source}，共 {len(s.restaurants)} 家）。可以換個料理或場合再試，例如 火鍋、約會")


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
        "notes": ([s.why_none] if done and s.why_none and not out["recommended"] else []) + found + (["offline：所有店套用同一份路線樣本，交通結果不是真的"] if offline else [])
                 + ([no_match(s)] if done and not any(out[k] for k in ("recommended", "uncertain", "rejected")) else []),
    }


HERE_CACHE = {}   # 店家資料（HERE）查過就留著，同一家不重查；重開後端才清掉


@app.post("/agent", response_model=AgentResponse, responses={400: {"model": Error}, 502: {"model": Error}},
          summary="選餐 agent：Gemini 決定查哪些店、要不要提替代方案；判定與排序由程式產生（D019）")
def agent_start(req: AgentRequest):
    import uuid
    args = proto_args(req)
    query = {k: getattr(args, k) for k in ("context", "budget", "dine_at", "origin", "walk", "meal")}
    if args.leave_at:
        query["leave_at"] = args.leave_at
    if req.cap_only:
        query["cap_only"] = True
    if req.likes or req.avoids:
        query.update(likes=req.likes, avoids=req.avoids)
    source, restaurants, rides = load_shops(args.origin, req.offline)
    pick = "retrieval" if req.planner == "rule" else "llm"   # 固定策略用關鍵字檢索（對照組），Gemini 自己讀評論挑
    s = (agent.Session(query, restaurants, proto.plans_offline, selection=pick) if req.offline
         else agent.Session(query, restaurants, proto.plans_online, proto.eta_fetcher(), now=datetime.now(),
                            lookup=proto.here_lookup(cache=HERE_CACHE), selection=pick,
                            verify=agent.gemini_verify if pick == "llm" else None, direct=lambda at: (source if source == "Neo4j" else "JSON 備援", rides)))
    s.source = source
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
    if not offline:
        import tdx  # 延後載入：offline 不需要金鑰
        tdx.spare.set(1)   # 留一個名額給追蹤公車，不用等推薦查完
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
    if not has_gemini_key():
        return JSONResponse({"error": "伺服器沒設定 GEMINI_API_KEY，請直接填表單"}, status_code=503)
    try:
        return parser.parse(req.text)
    except Exception as e:
        return JSONResponse({"error": f"需求解析失敗（{parser.gemini_error(e)}），請稍後再試或直接填表單"}, status_code=502)


def proto_args(req):
    from types import SimpleNamespace
    minutes = lambda t: t.replace(tzinfo=None).isoformat(timespec="minutes")
    return SimpleNamespace(context=req.context, budget=req.budget,
                           dine_at=minutes(req.dine_at), leave_at=req.leave_at and minutes(req.leave_at),
                           origin=f"{req.origin[0]},{req.origin[1]}",
                           meal=req.meal_min, walk=req.walk_min, k=req.recall_k)


if __name__ == "__main__":
    import uvicorn
    host, port = system("API_HOST", "127.0.0.1"), system("API_PORT", 8000)   # 部署時 API_HOST=0.0.0.0
    print(f"推薦 API：http://{host}:{port}  （只有 API；重播錄音 /demo、Swagger 文件 /docs）")
    print(f"資料：{data_path().relative_to(ROOT).as_posix()}；Ctrl+C 停止")
    uvicorn.run(app, host=host, port=port)
