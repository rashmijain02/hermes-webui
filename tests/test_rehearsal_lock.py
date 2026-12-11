"""Rehearsal lock (HERMES_WEBUI_REHEARSAL_LOCK): write allowlist, read denylist, no boot install.

The write-route inventory is read from the source of ``handle_post/put/patch/delete``
so a newly added write route is refused under the lock unless it is deliberately
added to the allowlist.
"""

from __future__ import annotations

import inspect
import io
import json
import re
from urllib.parse import urlparse

import pytest

FLAG = "HERMES_WEBUI_REHEARSAL_LOCK"
DENIED_BODY = {"error": "disabled_in_rehearsal"}

ALLOWED_WRITES = {
    "/api/auth/login",
    "/api/auth/logout",
    "/api/auth/passkey/options",
    "/api/auth/passkey/login",
    "/api/extensions/sidecar-proxy-consent",
}

# Sensitive reads that must be refused (every entry is a real handle_get route or
# lives under a handle_get route prefix; checked below).
DENIED_READS = [
    "/api/terminal/output",
    "/api/file",
    "/api/file/raw",
    "/api/list",
    "/api/folder/download",
    "/api/media",
    "/api/escape/file/read",
    "/api/escape/file/raw",
    "/api/escape/list",
    "/api/git/status",
    "/api/git/diff",
    "/api/git/branches",
    "/api/git-info",
    "/api/crons/output",
    "/api/crons/history",
    "/api/crons/run",
    "/api/session",
    "/api/session/export",
    "/api/session/stream",
    "/api/chat/stream",
    "/api/sessions/search",
    "/api/share/sometoken",
    "/api/settings",
    "/api/profile/active",
    "/api/profiles",
    "/api/memory",
    "/api/logs",
    "/api/skills/content",
    "/api/notes/item",
    "/api/wiki/page",
    "/api/rollback/list",
    "/api/rollback/diff",
    "/api/chat/cancel",
    "/api/approval/inject_test",
    "/api/clarify/inject_test",
]

# GETs needed to render the UI, sign in, load extensions, and check health.
ALLOWED_READS = [
    "/",
    "/index.html",
    "/sessions",
    "/session/abc123",
    "/static/app.js",
    "/session/static/app.js",
    "/extensions/templates/app.js",
    "/session/extensions/templates/app.js",
    "/login",
    "/health",
    "/favicon.ico",
    "/sw.js",
    "/manifest.json",
    "/api/auth/status",
    "/api/auth/oidc/start",
    "/api/auth/oidc/callback",
    "/api/extensions/status",
    "/api/extensions/registry",
    "/api/extensions/templates/sidecar/v1/ping",
    "/api/sessions",
    "/api/models",
    "/api/system/health",
    "/api/health/agent",
]


class FakeHandler:
    def __init__(self, body: bytes = b'{"probe": true}'):
        self.status = None
        self.headers = {"Content-Length": str(len(body)), "Content-Type": "application/json"}
        self.sent_headers = []
        self.body = bytearray()
        self.wfile = self
        self.rfile = io.BytesIO(body)
        self.client_address = ("127.0.0.1", 50000)
        self.close_connection = False
        self.command = "GET"
        self.path = "/"

    def send_response(self, status):
        self.status = status

    def send_header(self, name, value):
        self.sent_headers.append((name, value))

    def end_headers(self):
        pass

    def write(self, data):
        self.body.extend(data)

    def json(self):
        return json.loads(bytes(self.body).decode("utf-8"))


class _Reached(Exception):
    """Raised by the first post-guard stage of a handler: the lock let it through."""


def _routes():
    import api.routes as routes

    return routes


HANDLERS = {
    "GET": "handle_get",
    "POST": "handle_post",
    "PUT": "handle_put",
    "PATCH": "handle_patch",
    "DELETE": "handle_delete",
}


def _route_literals(func_name: str) -> list[str]:
    """Every literal path the named dispatcher matches, as a concrete request path."""
    source = inspect.getsource(getattr(_routes(), func_name))
    paths: set[str] = set()
    for match in re.finditer(r"parsed\.path\s*==\s*['\"]([^'\"]+)['\"]", source):
        paths.add(match.group(1))
    for match in re.finditer(r"parsed\.path\s+in\s*[\{\(\[]([^\}\)\]]*)[\}\)\]]", source):
        paths.update(re.findall(r"['\"]([^'\"]+)['\"]", match.group(1)))
    for match in re.finditer(r"parsed\.path\.startswith\(\s*['\"]([^'\"]+)['\"]", source):
        prefix = match.group(1)
        paths.add(prefix + "probe" if prefix.endswith("/") else prefix + "/probe")
    return sorted(paths)


def _write_routes() -> list[tuple[str, str]]:
    pairs = []
    for method in ("POST", "PUT", "PATCH", "DELETE"):
        for path in _route_literals(HANDLERS[method]):
            pairs.append((method, path))
    return pairs


def _arm_first_stage(monkeypatch, *, fail_on_reach: bool):
    """Make every stage a handler runs after the lock guard raise.

    With ``fail_on_reach`` the stage raises AssertionError (a refused request must
    never get there: no CSRF check, body read, proxying, diagnostics, or routing).
    Otherwise it raises ``_Reached`` so a test can prove the lock passed the request.
    """
    routes = _routes()

    def stage(*_args, **_kwargs):
        if fail_on_reach:
            raise AssertionError("handler work ran under the rehearsal lock")
        raise _Reached()

    monkeypatch.setattr(routes, "_check_csrf", stage)
    monkeypatch.setattr(routes, "_handle_extension_sidecar_proxy", stage)
    monkeypatch.setattr(routes, "read_body", stage)
    monkeypatch.setattr(routes.RequestDiagnostics, "maybe_start", staticmethod(stage))


def _drive(monkeypatch, method: str, path: str, *, fold: bool = True, fail_on_reach: bool):
    routes = _routes()
    handler = FakeHandler()
    handler.command = method
    handler.path = path
    parsed = urlparse(path)
    if fold:
        parsed = routes.fold_api_path(handler, parsed)
    _arm_first_stage(monkeypatch, fail_on_reach=fail_on_reach)
    try:
        result = getattr(routes, HANDLERS[method])(handler, parsed)
    except _Reached:
        return "reached", handler
    return result, handler


def _assert_denied(monkeypatch, method, path, *, fold=True):
    result, handler = _drive(monkeypatch, method, path, fold=fold, fail_on_reach=True)
    assert result is True, (method, path, result)
    assert handler.status == 403, (method, path, handler.status)
    assert handler.json() == DENIED_BODY, (method, path)
    assert handler.rfile.tell() == 0, f"{method} {path} read the request body"
    if method != "GET":
        # The body was declared but left unread: keep-alive must not reuse it.
        assert handler.close_connection is True, (method, path)


def _assert_reaches_dispatch(monkeypatch, method, path):
    result, handler = _drive(monkeypatch, method, path, fail_on_reach=False)
    assert result == "reached", f"{method} {path} was stopped before dispatch ({handler.status})"
    assert handler.status is None


@pytest.fixture
def lock_on(monkeypatch):
    monkeypatch.setenv(FLAG, "1")


@pytest.fixture
def lock_off(monkeypatch):
    monkeypatch.delenv(FLAG, raising=False)


# ── (a) every write route is refused unless allowlisted ─────────────────────


def test_write_route_inventory_is_complete():
    pairs = _write_routes()
    post_paths = {p for m, p in pairs if m == "POST"}
    # Sanity: the source scan really found the router's write surface.
    assert len(post_paths) > 100
    for required in ("/api/commands/exec", "/api/file/save", "/api/file/delete", "/api/git/push",
                     "/api/terminal/start", "/api/settings", "/api/extensions/install"):
        assert required in post_paths
    for method in ("PUT", "PATCH", "DELETE"):
        assert any(m == method for m, _ in pairs), method
    # Every allowlisted write is a real route (no stale entries).
    assert ALLOWED_WRITES <= post_paths


@pytest.mark.parametrize(
    "method,path",
    [pair for pair in _write_routes() if pair[1] not in ALLOWED_WRITES],
    ids=lambda v: v,
)
def test_non_allowlisted_write_is_refused(lock_on, monkeypatch, method, path):
    _assert_denied(monkeypatch, method, path)


@pytest.mark.parametrize("method", ["POST", "PUT", "PATCH", "DELETE"])
@pytest.mark.parametrize("path", ["/api/unknown-route", "/not-api", "/api/session/new/"])
def test_unknown_writes_fail_closed(lock_on, monkeypatch, method, path):
    _assert_denied(monkeypatch, method, path)


# ── (b) sensitive reads are refused ─────────────────────────────────────────


def test_denied_reads_are_real_get_routes():
    literals = _route_literals("handle_get")
    prefixes = [p[: -len("probe")] for p in literals if p.endswith("/probe")]
    for path in DENIED_READS:
        assert path in literals or any(path.startswith(p) for p in prefixes), path


@pytest.mark.parametrize("path", DENIED_READS)
def test_sensitive_read_is_refused(lock_on, monkeypatch, path):
    _assert_denied(monkeypatch, "GET", path)


# Mixed case and Unicode case-folding dispatch to the same routes; the lock must
# see the same folded path.
@pytest.mark.parametrize(
    "method,path",
    [
        ("GET", "/API/Terminal/Output"),
        ("GET", "/Api/File/Raw"),
        ("GET", "/api/ESCAPE/file/read"),
        ("GET", "/api/ſettings"),  # LATIN SMALL LETTER LONG S casefolds to "s"
        ("POST", "/API/Commands/Exec"),
        ("POST", "/Api/Git/Push"),
        ("PUT", "/API/MCP/Servers/x"),
        ("DELETE", "/API/Prompts"),
    ],
)
def test_case_variants_are_refused(lock_on, monkeypatch, method, path):
    _assert_denied(monkeypatch, method, path)


@pytest.mark.parametrize("path", ["/API/Terminal/Output", "/API/Commands/Exec"])
def test_unfolded_direct_call_is_still_refused(lock_on, monkeypatch, path):
    method = "GET" if "Terminal" in path else "POST"
    _assert_denied(monkeypatch, method, path, fold=False)


# ── (c) allowlisted writes and UI reads pass the lock ───────────────────────


@pytest.mark.parametrize("path", sorted(ALLOWED_WRITES))
def test_allowlisted_write_reaches_dispatch(lock_on, monkeypatch, path):
    _assert_reaches_dispatch(monkeypatch, "POST", path)


@pytest.mark.parametrize("method", ["POST", "PUT", "PATCH", "DELETE"])
@pytest.mark.parametrize(
    "path",
    ["/api/extensions/templates/sidecar/v1/run", "/API/Extensions/Templates/Sidecar/v1/run"],
)
def test_extension_sidecar_proxy_writes_reach_dispatch(lock_on, monkeypatch, method, path):
    _assert_reaches_dispatch(monkeypatch, method, path)


def test_mixed_case_login_reaches_dispatch(lock_on, monkeypatch):
    _assert_reaches_dispatch(monkeypatch, "POST", "/API/Auth/Login")


@pytest.mark.parametrize("path", ALLOWED_READS)
def test_ui_read_reaches_dispatch(lock_on, monkeypatch, path):
    _assert_reaches_dispatch(monkeypatch, "GET", path)


# ── (d) flag off: nothing changes ───────────────────────────────────────────


@pytest.mark.parametrize("method,path", _write_routes(), ids=lambda v: v)
def test_flag_off_writes_reach_dispatch(lock_off, monkeypatch, method, path):
    _assert_reaches_dispatch(monkeypatch, method, path)


@pytest.mark.parametrize("path", DENIED_READS)
def test_flag_off_reads_reach_dispatch(lock_off, monkeypatch, path):
    _assert_reaches_dispatch(monkeypatch, "GET", path)


@pytest.mark.parametrize("value", ["0", "false", "no", "off", "", "2"])
def test_falsy_flag_values_leave_lock_off(monkeypatch, value):
    monkeypatch.setenv(FLAG, value)
    _assert_reaches_dispatch(monkeypatch, "POST", "/api/commands/exec")


@pytest.mark.parametrize("value", ["1", "true", "TRUE", "yes", "on", " 1 "])
def test_truthy_flag_values_enable_lock(monkeypatch, value):
    monkeypatch.setenv(FLAG, value)
    _assert_denied(monkeypatch, "POST", "/api/commands/exec")


# ── (e) no dependency auto-install at boot ──────────────────────────────────


class _StopBoot(Exception):
    pass


def _boot_until_state_dirs(monkeypatch):
    """Run server.main() up to the state-dir setup with Agent imports 'missing'."""
    import api.config as config
    import api.session_recovery as session_recovery
    import api.startup as startup
    import server

    calls = []

    def fake_install(*_args, **_kwargs):
        calls.append("auto_install_agent_deps")
        return False

    def no_subprocess(*_args, **_kwargs):
        calls.append("subprocess.run")
        raise AssertionError("boot spawned a subprocess")

    class _StateDir:
        def mkdir(self, *_args, **_kwargs):
            raise _StopBoot()

    monkeypatch.setenv("HERMES_WEBUI_AUTO_INSTALL", "1")
    monkeypatch.setattr(server, "_ignore_sigpipe", lambda: None)
    monkeypatch.setattr(server, "install_crash_visibility", lambda: None)
    monkeypatch.setattr(server, "fix_credential_permissions", lambda: None)
    monkeypatch.setattr(server, "auto_install_agent_deps", fake_install)
    monkeypatch.setattr(server, "STATE_DIR", _StateDir())
    monkeypatch.setattr(startup.subprocess, "run", no_subprocess)
    monkeypatch.setattr(config, "print_startup_config", lambda: None)
    monkeypatch.setattr(config, "verify_hermes_imports", lambda: (False, ["run_agent"], {}))
    monkeypatch.setattr(config, "_HERMES_FOUND", True)
    monkeypatch.setattr(session_recovery, "recover_all_sessions_on_startup", lambda *a, **k: {})
    with pytest.raises(_StopBoot):
        server.main()
    return calls


def test_boot_does_not_attempt_dependency_install_under_lock(lock_on, monkeypatch):
    assert _boot_until_state_dirs(monkeypatch) == []


def test_boot_still_attempts_dependency_install_with_flag_off(lock_off, monkeypatch):
    # Proves the boot harness reaches the install call, so the test above is meaningful.
    assert _boot_until_state_dirs(monkeypatch) == ["auto_install_agent_deps"]
