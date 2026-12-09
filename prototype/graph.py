"""輕量證據圖譜（D020）：SQLite 節點表＋關係表。

    餐廳 ←ABOUT─ 評論片段 ─SUPPORTS／OPPOSES→ 情境標籤
                    └─FROM→ 來源影片        餐廳 ─MENTIONED_IN→ 來源影片

用法：
    python graph.py selftest
"""
import json
import re
import sqlite3
import sys

SCHEMA = """
CREATE TABLE IF NOT EXISTS nodes (id TEXT PRIMARY KEY, kind TEXT NOT NULL, label TEXT, data TEXT,
                                  owner TEXT NOT NULL DEFAULT 'shared');
CREATE TABLE IF NOT EXISTS edges (src TEXT NOT NULL, rel TEXT NOT NULL, dst TEXT NOT NULL,
                                  owner TEXT NOT NULL DEFAULT 'shared', PRIMARY KEY (src, rel, dst));
CREATE INDEX IF NOT EXISTS edges_dst ON edges (dst, rel);
"""
TAG = re.compile(r"^【(.*?)(?:｜(.*?))?】")   # corpus/2_餐廳抽取.ipynb 的 tagged()：【面向｜標籤、標籤】原文


def build(restaurants, path=":memory:"):
    """建立圖譜並寫入研究語料（owner＝shared）；回傳連線。"""
    g = sqlite3.connect(path, check_same_thread=False)
    g.executescript(SCHEMA)
    return add(g, restaurants)


def add(g, restaurants, owner="shared"):
    """把 restaurants.json 格式的餐廳寫進圖譜。owner 區分研究語料（shared）與使用者個人語料（例如 user:1）。
    ponytail: restaurants.json 沒保存「片段 → 哪支影片」，只有一支來源影片時才連 FROM；多支時只連餐廳 MENTIONED_IN。"""
    node = lambda id_, kind, label, data=None: g.execute(
        "INSERT OR IGNORE INTO nodes VALUES (?, ?, ?, ?, ?)", (id_, kind, label, json.dumps(data, ensure_ascii=False), owner))
    edge = lambda s, rel, d: g.execute("INSERT OR IGNORE INTO edges VALUES (?, ?, ?, ?)", (s, rel, d, owner))
    for r in restaurants:
        rid = f"restaurant:{r['id']}"
        node(rid, "restaurant", r["name"])
        videos = [s["video"] for s in r.get("sources", [])]
        for v, s in zip(videos, r.get("sources", [])):
            node(f"source:{v}", "source", v, s)
            edge(rid, "MENTIONED_IN", f"source:{v}")
        for stance, rel, texts in (("支持", "SUPPORTS", r.get("reviews", [])), ("反證", "OPPOSES", r.get("counter", []))):
            for i, raw in enumerate(texts):
                m = TAG.match(raw)
                aspect, tags = (m.group(1), [t for t in (m.group(2) or "").split("、") if t]) if m else (None, [])
                fid = f"fragment:{owner}:{r['id']}:{stance}:{i}"
                node(fid, "fragment", TAG.sub("", raw), {"stance": stance, "aspect": aspect})
                edge(fid, "ABOUT", rid)
                for t in tags:
                    node(f"tag:{t}", "tag", t)
                    edge(fid, rel, f"tag:{t}")
                if len(videos) == 1:
                    edge(fid, "FROM", f"source:{videos[0]}")
    g.commit()
    return g


def evidence(g, restaurant_id, owners=("shared",)):
    """沿圖譜取出一間餐廳的證據路徑：片段原文、支持或反證、面向、情境標籤、來源影片。"""
    marks = ",".join("?" * len(owners))
    rows = g.execute(f"""SELECT n.id, n.label, n.data, n.owner FROM edges e JOIN nodes n ON n.id = e.src
                         WHERE e.rel = 'ABOUT' AND e.dst = ? AND n.owner IN ({marks}) ORDER BY n.rowid""",
                     (f"restaurant:{restaurant_id}", *owners)).fetchall()
    out = []
    for fid, text, data, owner in rows:
        data = json.loads(data)
        out_edges = g.execute("SELECT rel, dst FROM edges WHERE src = ? ORDER BY rowid", (fid,)).fetchall()
        out.append({"text": text, "stance": data["stance"], "aspect": data["aspect"],
                    "tags": [d.removeprefix("tag:") for rel, d in out_edges if rel in ("SUPPORTS", "OPPOSES")],
                    "sources": [d.removeprefix("source:") for rel, d in out_edges if rel == "FROM"], "owner": owner})
    return out


def selftest():
    shop = {"id": "R1", "name": "示意餐廳 A", "reviews": ["【用餐氛圍｜慶生、朋友】包廂很適合慶生"],
            "counter": ["【料理風味】口味偏鹹"], "sources": [{"video": "https://youtu.be/x", "published_at": "2025-05-28"}]}
    g = build([shop])
    ev = evidence(g, "R1")
    assert [e["text"] for e in ev] == ["包廂很適合慶生", "口味偏鹹"]
    assert ev[0] == {"text": "包廂很適合慶生", "stance": "支持", "aspect": "用餐氛圍", "tags": ["慶生", "朋友"],
                     "sources": ["https://youtu.be/x"], "owner": "shared"}
    assert ev[1]["stance"] == "反證" and ev[1]["tags"] == []
    # 個人語料與研究語料分開：預設只看 shared（論文實驗用），指定 owners 才納入使用者上傳的
    add(g, [{"id": "R1", "name": "示意餐廳 A", "reviews": ["【CP 值】很划算"]}], owner="user:1")
    assert len(evidence(g, "R1")) == 2
    assert [e["text"] for e in evidence(g, "R1", owners=("shared", "user:1"))][-1] == "很划算"
    print("graph selftest ok")


if __name__ == "__main__":
    if sys.argv[1:] == ["selftest"]:
        selftest()
