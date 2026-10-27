# -*- coding: utf-8 -*-
"""给 WeLink 同事/群发消息的封装脚本（供 codeagent 调用）。

用法：
    python send_msg.py <完整账号> <消息内容...>

账号必须是完整 WeLink 账号：
    ① 拼音首字母 + 8位数字（如 l00951924 / l30076656）
    ② 拼音首字母 + wx + 数字（如 twx1159283）
    纯数字长 ID（>=10位）视为群 ID。
其他格式会被拒绝（裸 wxID / 纯数字工号 / 缺前缀等）。

脚本内部用 UTF-8 构造 JSON 并 POST 到本地回调接口，避免 Windows
cmd 下单引号/中文编码导致的问题。codeagent 不需要自己拼 JSON。
"""
import json
import re
import sys
import urllib.request

PORT = 4081


def valid_account(account: str) -> bool:
    return bool(
        re.match(r"^[a-zA-Z](?:wx\d+|\d{8})$", account)
        or re.match(r"^\d{10,}$", account)
    )


def main() -> int:
    args = sys.argv[1:]
    if len(args) < 2:
        print("用法: python send_msg.py <完整账号> <消息内容...>")
        print("示例: python send_msg.py l00951924 记得检视 MR123")
        return 2
    account = args[0].strip()
    text = " ".join(args[1:]).strip()
    if not valid_account(account):
        print(f"账号格式无效被拒: {account!r}")
        print("有效格式：①拼音首字母+8位数字(如 l00951924) ②拼音首字母+wx+数字(如 twx1159283) ③>=10位纯数字群ID")
        return 2
    if not text:
        print("消息内容为空")
        return 2
    body = json.dumps({"account": account, "text": text}, ensure_ascii=False).encode("utf-8")
    req = urllib.request.Request(
        f"http://127.0.0.1:{PORT}/send",
        data=body,
        headers={"Content-Type": "application/json; charset=utf-8"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=30) as resp:
            result = json.loads(resp.read().decode("utf-8"))
    except Exception as e:
        print(f"发送失败: {e}")
        return 1
    if result.get("ok"):
        print(f"已发送给 {account}: {text[:60]}")
        return 0
    print(f"发送被拒: {result.get('error', '未知错误')}")
    return 1


if __name__ == "__main__":
    sys.exit(main())
