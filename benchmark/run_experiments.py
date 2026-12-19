import csv
import glob
import os
import statistics
import sys
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from core.paths import PROJECT_ROOT, resolve_path


def analyze_latest_log(log_dir=None):
    log_dir = str(resolve_path(log_dir or PROJECT_ROOT / "logs"))
    files = sorted(glob.glob(os.path.join(log_dir, "*.csv")))
    if not files:
        print("找不到任何 logs/*.csv 紀錄檔，請先執行 python main.py。")
        return

    latest = files[-1]
    fps_list = []
    infer_ms_list = []
    e2e_ms_list = []
    triggers = 0

    with open(latest, "r", encoding="utf-8") as f:
        reader = csv.DictReader(f)
        for row in reader:
            if row.get("fps"):
                fps_list.append(float(row["fps"]))
            if row.get("infer_ms"):
                infer_ms_list.append(float(row["infer_ms"]))
            if row.get("end_to_end_ms"):
                e2e_ms_list.append(float(row["end_to_end_ms"]))
            if row.get("triggered_action"):
                triggers += 1

    print(f"分析檔案：{latest}")
    print(f"總影格數：{len(fps_list)}")
    if fps_list:
        print(f"平均 FPS：{statistics.mean(fps_list):.2f}")
    if infer_ms_list:
        print(f"平均推論延遲：{statistics.mean(infer_ms_list):.2f} ms")
    if e2e_ms_list:
        print(f"端到端指令延遲：平均 {statistics.mean(e2e_ms_list):.2f} ms / 最大 {max(e2e_ms_list):.2f} ms")
    print(f"指令觸發總次數：{triggers}")


if __name__ == "__main__":
    analyze_latest_log()