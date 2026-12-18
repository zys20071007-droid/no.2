import time
from actions.os_executor import OSExecutor


def main():
    executor = OSExecutor()
    print("3 秒後開始測試動作執行器（請勿移動滑鼠鍵盤）...")
    time.sleep(3)

    print("1. 測試向下捲動...")
    res = executor.execute_gesture_event("SCROLL_DOWN", scroll_amount=0.05)
    print("結果：", res)
    time.sleep(0.5)

    print("2. 測試捏合（播放/暫停）...")
    res = executor.execute_gesture_event("PINCH")
    print("結果：", res)


if __name__ == "__main__":
    main()
