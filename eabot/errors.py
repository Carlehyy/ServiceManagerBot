# -*- coding: utf-8 -*-
"""共享异常类型（独立于具体模块，避免循环导入）。"""

__all__ = ["ConfigError"]


class ConfigError(Exception):
    """配置缺失/非法/路径解析失败。消息面向运维（含修复指引）。"""
