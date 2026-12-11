"""Rehearsal lock: an opt-in lockdown for demo/rehearsal deployments.

When ``HERMES_WEBUI_REHEARSAL_LOCK`` is truthy the WebUI keeps rendering, but:

* every write (POST/PUT/PATCH/DELETE) is refused with
  ``403 {"error": "disabled_in_rehearsal"}`` unless it is on a small
  allowlist (sign-in/sign-out, extension sidecar-proxy consent, and the
  extension sidecar proxy itself, which enforces its own consent);
* reads that expose shell, file, git, cron output, transcripts, settings or
  profile detail are refused the same way;
* boot never attempts to install Agent dependencies.

The check runs on the same case-folded matching path that the route
dispatcher uses (``fold_api_path``), so a mixed-case request cannot reach a
route the lock refuses. With the flag off, :func:`deny_in_rehearsal` returns
``False`` without touching the request.
"""

from __future__ import annotations

import os

ENV_FLAG = "HERMES_WEBUI_REHEARSAL_LOCK"
DENIED_ERROR = "disabled_in_rehearsal"

_WRITE_METHODS = frozenset({"POST", "PUT", "PATCH", "DELETE"})

# Writes allowed under the lock: only what a viewer needs to sign in or out
# (password and passkey sign-in; passkey registration/deletion stays refused)
# and to consent to an extension's sidecar proxy.
ALLOWED_WRITE_PATHS = frozenset(
    {
        "/api/auth/login",
        "/api/auth/logout",
        "/api/auth/passkey/options",
        "/api/auth/passkey/login",
        "/api/extensions/sidecar-proxy-consent",
    }
)

# Reads refused under the lock (exact matching paths).
DENIED_READ_PATHS = frozenset(
    {
        # Files and directories.
        "/api/file",
        "/api/list",
        "/api/media",
        # Git.
        "/api/git-info",
        # Cron output and history.
        "/api/crons/output",
        "/api/crons/history",
        "/api/crons/run",
        # Session transcripts and their exports/streams.
        "/api/session",
        "/api/session/export",
        "/api/session/stream",
        "/api/chat/stream",
        "/api/sessions/search",
        # Settings and profile detail.
        "/api/settings",
        "/api/profiles",
        # Other stored content readers.
        "/api/memory",
        "/api/logs",
        "/api/skills/content",
        "/api/notes/item",
        "/api/wiki/page",
        # Agent/provider configuration and workspace state.
        "/api/mcp/servers",
        "/api/mcp/tools",
        "/api/providers",
        "/api/dashboard/config",
        "/api/insights",
        "/api/session/worktree/status",
        # May contact the network.
        "/api/updates/check",
        # GET routes with side effects.
        "/api/chat/cancel",
        "/api/approval/inject_test",
        "/api/clarify/inject_test",
    }
)

# Reads refused under the lock (matching-path prefixes).
DENIED_READ_PREFIXES = (
    "/api/terminal/",
    "/api/file/",
    "/api/folder/",
    "/api/escape/",
    "/api/git/",
    "/api/share/",
    "/api/profile/",
    "/api/rollback/",
    "/api/kanban/",
)


def rehearsal_lock_enabled() -> bool:
    """Return True when ``HERMES_WEBUI_REHEARSAL_LOCK`` is truthy."""
    return os.environ.get(ENV_FLAG, "").strip().lower() in ("1", "true", "yes", "on")


def _matching_path(path: str) -> str:
    # The dispatcher folds /api/ paths (fold_api_path); fold again here so a
    # direct caller that skipped folding still cannot slip past the lock.
    path = path or ""
    return path.casefold() if path.casefold().startswith("/api/") else path


def _is_allowed_write(path: str) -> bool:
    if path in ALLOWED_WRITE_PATHS:
        return True
    from api.routes import _match_extension_sidecar_proxy_path

    return _match_extension_sidecar_proxy_path(path) is not None


def _is_denied_read(path: str) -> bool:
    return path in DENIED_READ_PATHS or path.startswith(DENIED_READ_PREFIXES)


def is_denied(method: str, path: str) -> bool:
    """Return True when the lock refuses ``method`` on ``path`` (flag-independent)."""
    path = _matching_path(path)
    if str(method).upper() in _WRITE_METHODS:
        return not _is_allowed_write(path)
    return _is_denied_read(path)


def deny_in_rehearsal(handler, parsed, method: str) -> bool:
    """Send the 403 and return True when the lock refuses this request.

    Runs before the request body is read, so the connection is closed when a
    body was declared (otherwise the unread bytes would poison keep-alive).
    """
    if not rehearsal_lock_enabled():
        return False
    if not is_denied(method, getattr(parsed, "path", "")):
        return False
    from api.helpers import arm_connection_close_if_body_pending, j

    arm_connection_close_if_body_pending(handler)
    j(handler, {"error": DENIED_ERROR}, status=403)
    return True
