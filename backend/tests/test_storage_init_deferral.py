"""存储建表不再发生在 import 期，而是由 `main.lifespan` 统一初始化。

导入 router 会连带导入 storage 模块；如果这些模块在导入时建表/迁移，
测试、CLI 与冷启动都会产生磁盘副作用。这里用 AST 断言守住两条边界：
1. storage 模块顶层不得调用 init_db()；
2. main.lifespan 必须显式初始化四个存储库；脚本入口自行初始化。
"""

from __future__ import annotations

import ast
from pathlib import Path

BACKEND_DIR = Path(__file__).resolve().parents[1]

STORAGE_MODULES = {
    "job_tracker.py": "job_tracker",
    "knowledge.py": "knowledge",
    "resume_history.py": "resume_history",
    "review.py": "review_storage",
}

SCRIPT_INIT_CALLS = {
    "create_demo_reviews.py": {"review"},
    "import_review_from_logs.py": {"review"},
    "recover_review_from_logs.py": {"review"},
    "seed_job_tracker_demo.py": {"jt", "review"},
}


def _parse(path: Path) -> ast.Module:
    return ast.parse(path.read_text(encoding="utf-8"), filename=str(path))


def _module_level_init_calls(path: Path) -> list[int]:
    tree = _parse(path)
    return [
        node.lineno
        for node in tree.body
        if isinstance(node, ast.Expr)
        and isinstance(node.value, ast.Call)
        and isinstance(node.value.func, ast.Name)
        and node.value.func.id == "init_db"
    ]


def _init_db_receivers(function: ast.AST) -> set[str]:
    receivers: set[str] = set()
    for node in ast.walk(function):
        if (
            isinstance(node, ast.Call)
            and isinstance(node.func, ast.Attribute)
            and node.func.attr == "init_db"
            and isinstance(node.func.value, ast.Name)
        ):
            receivers.add(node.func.value.id)
    return receivers


def _find_function(tree: ast.Module, name: str) -> ast.AST:
    for node in tree.body:
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) and node.name == name:
            return node
    raise AssertionError(f"{name}() not found")


def test_storage_modules_do_not_initialize_database_at_import():
    offenders = {}
    for filename in STORAGE_MODULES:
        lines = _module_level_init_calls(
            BACKEND_DIR / "services" / "storage" / filename
        )
        if lines:
            offenders[filename] = lines
    assert offenders == {}, f"模块导入期仍在建表: {offenders}"


def test_lifespan_initializes_all_storage_databases():
    tree = _parse(BACKEND_DIR / "main.py")
    receivers = _init_db_receivers(_find_function(tree, "lifespan"))
    assert set(STORAGE_MODULES.values()) <= receivers


def test_cli_scripts_initialize_storage_before_use():
    missing = {}
    for filename, expected in SCRIPT_INIT_CALLS.items():
        tree = _parse(BACKEND_DIR / "scripts" / filename)
        receivers = _init_db_receivers(_find_function(tree, "main"))
        absent = expected - receivers
        if absent:
            missing[filename] = sorted(absent)
    assert missing == {}, f"脚本入口缺少显式建表: {missing}"
