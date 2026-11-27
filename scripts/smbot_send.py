"""服务经理Bot（TypeScript 版）给 agent 用的发消息脚本：python smbot_send.py <账号> <消息>

只投递到 TS 服务的回调端口（SMBOT_CALLBACK_PORT，默认 4181）。
拒绝 4081：开发期绝不把消息打进现网 Python Bot 的回调。
"""
import json
import os
import sys
import urllib.request

PROD_CALLBACK_PORT = 4081


def main() -> int:
    if len(sys.argv) < 3:
        print("用法: python smbot_send.py <账号> <消息内容>")
        return 2
    account, text = sys.argv[1].strip(), " ".join(sys.argv[2:]).strip()
    port = int(os.environ.get("SMBOT_CALLBACK_PORT") or 4181)
    if port == PROD_CALLBACK_PORT and os.environ.get("SMBOT_ALLOW_PROD_CALLBACK") != "1":
        print("拒绝发送：4081 属于现网 Python Bot，TS 开发期不得使用")
        return 3
    req = urllib.request.Request(
        f"http://127.0.0.1:{port}/send",
        data=json.dumps({"account": account, "text": text}, ensure_ascii=False).encode("utf-8"),
        headers={"Content-Type": "application/json; charset=utf-8"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=15) as r:
            print(r.read().decode("utf-8", "replace"))
            return 0
    except Exception as e:  # noqa: BLE001
        print(f"发送失败: {type(e).__name__}: {e}")
        return 1


if __name__ == "__main__":
    sys.exit(main())
