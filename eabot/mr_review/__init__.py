# -*- coding: utf-8 -*-
"""mr-review 业务子包（T07~T11 / DD-003/DD-004）。

子域划分（自 earobot.py 渐进迁移，签名不变/仅显式化隐式全局依赖）：
- resume.py     中断恢复 + ch35 补检扫描（T07，步序③）
- service.py    MR 检视执行链（T08，步序④a）
- protection.py 高风险回复保护（T09，步序④b）
- digest.py     定时摘要与进度查询（T10，步序④c）
- faq.py        FAQ 域（T11，步序④d）
"""
