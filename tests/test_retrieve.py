"""情境召回與 RQ1 評估。不呼叫 Gemini 與 TDX。"""
import os
import unittest

import paths  # noqa: F401  先設好模組路徑
import retrieve as module  # noqa: E402
from retrieve import evaluate, retrieve


class RetrieveTest(unittest.TestCase):
    def test_retrieve(self):
        shops = [{"id": "A", "name": "示意餐廳", "reviews": ["包廂很適合慶生", "學生聚餐首選"]},
                 {"id": "B", "name": "蘇媽媽湯圓", "reviews": ["皮很Q，湯頭清甜"]},
                 {"id": "C", "name": "老店", "reviews": ["學生很多"]}]
        for m in ("bigram", "bm25"):
            hits, notes = retrieve("慶生", shops, m)
            assert list(hits) == ["A"] and hits["A"]["quote"] == "包廂很適合慶生" and not notes, (m, hits)   # 單字「生」不算
            hits, _ = retrieve("湯圓", shops, m)
            assert list(hits) == ["B"] and hits["B"]["quote"] is None    # 只靠店名，不拿評論充當依據
            assert retrieve("火星料理", shops, m)[0] == {}
        assert 0 < retrieve("慶生", shops, "bm25")[0]["A"]["score"] <= 1   # 固定尺度
        # 沒金鑰時 vector／hybrid 退回 bm25，並告知
        key = os.environ.pop("GEMINI_API_KEY", None)
        hits, notes = retrieve("慶生", shops, "hybrid")
        assert list(hits) == ["A"] and "改用關鍵字" in notes[0]
        if key:
            os.environ["GEMINI_API_KEY"] = key
        # 向量路徑：換掉 embed，用假的向量測融合與門檻
        real, fake = module.embed, {"慶生": [1, 0], "包廂很適合慶生": [0.9, 0.1], "學生聚餐首選": [0.2, 1], "示意餐廳": [0, 1],
                             "蘇媽媽湯圓": [0, 1], "皮很Q，湯頭清甜": [0, 1], "老店": [0, 1], "學生很多": [0.5, 0.866]}
        module.embed = lambda texts, task: [fake[t] for t in texts]
        os.environ.setdefault("GEMINI_API_KEY", "test")
        hits, _ = retrieve("慶生", shops, "vector")
        assert list(hits) == ["A"], hits   # C 的餘弦 0.5 < min_cos 0.6
        module.embed = real
        if not key:
            os.environ.pop("GEMINI_API_KEY")

    def test_evaluate(self):
        shops = [{"id": "A", "name": "甲", "reviews": ["包廂很適合慶生"]},
                 {"id": "B", "name": "乙", "reviews": ["湯頭清甜"]},
                 {"id": "C", "name": "丙", "reviews": ["湯頭很鹹"]}]
        labels = [{"context": "湯頭", "relevant": ["乙"]}, {"context": "湯頭", "relevant": ["丙"]},
                  {"context": "慶生", "relevant": ["甲"]}, {"context": "火鍋", "relevant": []}]
        s = evaluate(labels, shops, k=5, methods=("bm25",))["bm25"]
        # 湯頭：乙丙同分、依 id 排，乙第 1、丙第 2 → MRR (1 + 0.5 + 1) / 3；Precision (0.5 + 0.5 + 1) / 3
        assert s["recall"] == 1.0 and s["precision"] == 0.67 and s["mrr"] == 0.83 and s["false_hits"] == 0, s
        try:
            evaluate([{"context": "x", "relevant": ["不存在"]}], shops, 5)
            raise AssertionError("未知店名要報錯")
        except ValueError:
            pass
        key = os.environ.pop("GEMINI_API_KEY", None)
        assert "error" in evaluate(labels, shops, 5, ("vector",))["vector"]   # 退回 bm25 → 記為失敗，不冒充
        if key:
            os.environ["GEMINI_API_KEY"] = key


if __name__ == "__main__":
    unittest.main()
