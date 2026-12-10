"""測試共用：把 api/、api/core/、api/tdx/ 放進模組搜尋路徑。"""
import sys
from pathlib import Path

ROOT = Path(__file__).parent.parent
CORE = ROOT / "api" / "core"
sys.path[:0] = [str(ROOT / "api"), str(CORE), str(ROOT / "api" / "tdx")]
