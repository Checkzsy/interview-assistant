"""CI 清单守护：后端测试文件必须显式出现在 ci.yml 的执行清单中。

`ci.yml` 的 backend job 使用显式文件清单而不是 `pytest tests`，历史上多次出现
新测试文件本地通过、CI 从未执行的情况。本测试把清单与 `backend/tests/` 绑定。
"""

import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
CI_YML = ROOT / ".github" / "workflows" / "ci.yml"
TESTS_DIR = Path(__file__).resolve().parent


def _ci_test_files() -> set[str]:
    text = CI_YML.read_text(encoding="utf-8")
    return set(re.findall(r"tests/(test_[A-Za-z0-9_]+\.py)", text))


def test_every_backend_test_file_runs_in_ci():
    listed = _ci_test_files()
    missing = sorted(path.name for path in TESTS_DIR.glob("test_*.py") if path.name not in listed)
    assert listed, "ci.yml 中未解析到任何后端测试文件"
    assert missing == [], f"以下测试文件未加入 ci.yml: {missing}"


def test_ci_list_only_references_existing_files():
    missing = sorted(name for name in _ci_test_files() if not (TESTS_DIR / name).exists())
    assert missing == [], f"ci.yml 引用了不存在的测试文件: {missing}"


def test_every_desktop_test_file_runs_in_ci():
    desktop_dir = ROOT / "desktop"
    text = CI_YML.read_text(encoding="utf-8")
    match = re.search(r"^\s*run: node --test (.+)$", text, re.MULTILINE)
    assert match, "ci.yml 中未解析到 desktop node --test 清单"
    listed = set(match.group(1).split())
    actual = {path.name for path in desktop_dir.glob("*.test.js")}
    missing = sorted(actual - listed)
    stale = sorted(listed - actual)
    assert missing == [], f"以下桌面测试未加入 ci.yml: {missing}"
    assert stale == [], f"ci.yml 引用了不存在的桌面测试: {stale}"


def test_backend_path_filter_covers_root_launchers():
    text = CI_YML.read_text(encoding="utf-8")
    match = re.search(
        r"^            backend:\n((?:              - [^\n]+\n)+)",
        text,
        re.MULTILINE,
    )
    assert match, "ci.yml 中未解析到 backend 路径过滤器"
    paths = set(re.findall(r"- '([^']+)'", match.group(1)))
    expected = {
        "backend/**",
        "start.py",
        "quick-start.py",
        "quick_start.py",
        "启动.bat",
        "quick_start_hidden.cmd",
        ".github/workflows/ci.yml",
    }
    missing = sorted(expected - paths)
    assert missing == [], f"backend 路径过滤器遗漏: {missing}"


def test_ci_gate_depends_on_changes_job():
    text = CI_YML.read_text(encoding="utf-8")
    marker = "\n  ci-gate:\n"
    assert marker in text, "ci.yml 中未找到 ci-gate job"
    gate = text.split(marker, 1)[1]
    needs_match = re.search(r"^    needs: \[([^\]]+)\]$", gate, re.MULTILINE)
    assert needs_match, "ci-gate 缺少 needs 列表"
    needs = {item.strip() for item in needs_match.group(1).split(",")}
    assert "changes" in needs, "ci-gate 必须依赖 changes job"
    assert "${{ needs.changes.result }}" in gate, "ci-gate 结果循环必须检查 needs.changes.result"
