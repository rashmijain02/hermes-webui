"""Static contract checks for the AetherWorks Studio extension (multilora-ux fork only).

The Studio is plain DOM code served from ``extensions/aetherworks-studio``. These checks pin the
security-relevant parts of its contract without a browser: no HTML injection sinks, no inline
handlers, no external loads, a fixed frame-origin allowlist, a preview iframe sandboxed to
``allow-scripts`` only, and the slice-B ``data-testid`` hooks the acceptance suite relies on.
``node --check`` runs when Node is available (skipped otherwise, like the other extension tests).
"""

import re
import shutil
import subprocess
from pathlib import Path

import pytest

EXT = Path(__file__).parent.parent / "extensions" / "aetherworks-studio"
JS = (EXT / "studio.js").read_text(encoding="utf-8")
CSS = (EXT / "studio.css").read_text(encoding="utf-8")
# Code without comments, so prose like "no innerHTML" in a comment does not count.
CODE = re.sub(r"/\*.*?\*/", "", JS, flags=re.S)
CODE = re.sub(r"^\s*//.*$", "", CODE, flags=re.M)


def test_no_html_injection_sinks_or_inline_handlers():
    for sink in ("innerHTML", "outerHTML", "insertAdjacentHTML", "document.write", "eval(",
                 "new Function", "setAttribute('on", 'setAttribute("on'):
        assert sink not in CODE, sink


def test_no_external_loads():
    assert not re.search(r"https?://(?!127\.0\.0\.1:87(88|89|90)\b)", JS), "external URL in studio.js"
    assert "@import" not in CSS and "url(" not in CSS


def test_frame_origins_are_a_fixed_allowlist():
    assert "const IDE_ORIGIN = 'http://127.0.0.1:8789';" in JS
    assert "const PREVIEW_ORIGIN = 'http://127.0.0.1:8790';" in JS
    assert "const FRAME_ORIGINS = new Set([IDE_ORIGIN, PREVIEW_ORIGIN]);" in JS
    handler = JS[JS.index("window.addEventListener('message'"):]
    handler = handler[:handler.index("});") + 3]
    assert "FRAME_ORIGINS.has(e.origin)" in handler
    assert "e.source === ideFrame.contentWindow" in handler
    assert "e.source === previewFrame.contentWindow" in handler
    assert "textContent" in handler


def test_preview_iframe_sandbox_is_allow_scripts_only():
    sandboxes = re.findall(r"sandbox: '([^']*)'", JS)
    assert "allow-scripts" in sandboxes, sandboxes
    for value in sandboxes:
        if value != "allow-scripts":  # the IDE frame (its own origin), never top navigation
            assert "allow-top-navigation" not in value
    preview = JS[JS.index("'data-testid': 'preview-frame'") - 200:JS.index("'data-testid': 'preview-frame'") + 200]
    assert "sandbox: 'allow-scripts'," in preview


@pytest.mark.parametrize("testid", [
    "card-extend", "extend-dialog", "extend-name", "extend-brief", "extend-criterion-",
    "extend-add-criterion", "extend-submit", "extend-cancel", "extend-error", "prompt-banner",
    "prompt-banner-copy", "prompt-banner-dismiss", "project-switcher", "project-option-",
    "copy-header", "copy-name", "copy-source-starter", "copy-starter-commit", "copy-revision",
    "copy-brief", "copy-criteria", "copy-criterion", "copy-verified", "revision-list",
    "revision-item-", "split-agent-pane", "ide-frame", "split-ide-unavailable-reason",
    "unsaved-indicator", "save-revision", "save-unavailable-reason", "save-status",
    "save-conflict", "save-conflict-file", "save-invalid", "save-invalid-problem",
    "frame-message", "preview-open", "preview-pane", "preview-frame", "preview-unsaved-note",
    "preview-unavailable-reason", "checks-panel", "check-run-", "checks-unavailable-reason",
    "check-item-", "check-status", "check-reason", "check-subject", "check-mode",
    "check-grader-hash", "check-exercise-label", "check-historical-label", "check-not-checked",
    "check-release-blocking", "run-association", "run-association-label", "run-stop",
    "run-retry", "timeline-attempt-", "exercise-reset", "exercise-generation", "stop-dialog",
    "stop-confirm", "stop-cancel", "retry-dialog", "retry-confirm", "retry-cancel",
    "reset-dialog", "reset-confirm-input", "reset-confirm", "reset-cancel", "delete-project",
    "delete-dialog", "delete-affected", "delete-retained", "delete-export", "delete-confirm",
    "delete-cancel",
])
def test_slice_b_testids_present(testid):
    assert "'" + testid in JS, testid


def test_dialogs_are_modal_and_trap_focus():
    assert "role: 'dialog', 'aria-modal': 'true'" in JS
    assert "e.key === 'Escape'" in JS and "e.key !== 'Tab'" in JS


def test_node_syntax_check():
    node = shutil.which("node")
    if not node:
        pytest.skip("node not installed")
    result = subprocess.run([node, "--check", str(EXT / "studio.js")], capture_output=True,
                            text=True, timeout=60)
    assert result.returncode == 0, result.stderr
