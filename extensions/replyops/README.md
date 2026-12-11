# ReplyOps extension

A panel over WebUI's chat for one ReplyOps account. It is Phase 5 of the
`prompt-evolution-lab` workshop in the `multi-lora` learning repository
(`workshops/prompt-evolution-lab/`), and one client of the ReplyOps API
(`docs/prompt-evolution-lab/API.md` there).

- **Data:** comes only through WebUI's fixed proxy path
  `api/extensions/replyops/sidecar/v1/...` to the ReplyOps API server on
  `http://127.0.0.1:8767` (`replyops serve`, `hermes replyops serve` or `replyops-sidecar`;
  `replyops/api.py` in that workshop). WebUI adds the `token-v1` header; this script never
  sees the token.
- **Views:** overview; imports (metadata only); production drafting (jobs, review state,
  and per job a revision timeline with hashes, draft text, plan, citations, receipts,
  reviews and `STALE_REVISION`, correction metadata); learning, synthetic only
  (conversions and gate codes, approved snapshots, source-family splits, replays,
  optimization jobs, evaluations, program releases); the content-free audit trail.
- **Production vs learning:** production drafts of the owner's real mail are marked
  "production · real"; learning views are marked synthetic. Source mail text appears only
  when the operator opens a draft's **Show source context** (point in time, up to the
  draft's cutoff) and is dropped when the panel closes.
- **Not sent, human review:** every draft is labelled unsent. There are no approve, reject,
  revise or send buttons; those stay on the `replyops` CLI.
- **Start a new run:** shown in Production drafting only when the server runs with
  `--scope draft`. The browser picks a dataset, program, a model from the server's allowlist
  and the first N threads or one thread; the server runs the same drafting code as
  `replyops draft`. The browser never calls a model and never sees the model key.
- **Storage:** only the last opened tab and the `open_on_load` setting. No ReplyOps data and
  no tokens are stored in the browser.

## Run locally

Paths below are relative to the fork checkout (`external/hermes-webui` in `multi-lora`).
Use isolated state directories so your real Hermes home is untouched.

1. Start the sidecar from `workshops/prompt-evolution-lab` in `multi-lora`
   (`uv run replyops-sidecar --profile <profile>`, see that workshop's
   `docs/prompt-evolution-lab/WORKBENCH.md`), with the same `HERMES_WEBUI_STATE_DIR` you
   give WebUI.
2. Start WebUI with authentication on (`token-v1` returns 403 while auth is off) and this
   directory as the extension source:

   ```bash
   HERMES_WEBUI_PASSWORD=<choose-one> \
   HERMES_WEBUI_STATE_DIR=<isolated-state-dir> \
   HERMES_WEBUI_EXTENSION_DIR=extensions \
   HERMES_WEBUI_EXTENSION_MANIFEST=replyops/manifest.json \
   ./start.sh
   ```

   Or use `multilora-manifest.json`, which loads it next to the Workshop Hub and the
   PersonaDesk Workbench (`ux-workspace/scripts/start_workspace.py --replyops-profile ...`
   in `multi-lora` does this).
   AetherWorks Studio uses `studio-manifest.json` instead: its control sidecar and the
   ReplyOps API occupy port 8767 in separate launch modes and must not share a manifest.
3. Sign in, open **Settings → Extensions**, and grant sidecar proxy consent for `replyops`.
   WebUI then mints the token file the sidecar reads.
4. Click **ReplyOps** (top right).

The toggle and open panel opt out of the app titlebar's window-drag region so their
full visible controls remain clickable in Electron hosts such as VS Code's Integrated
Browser. After updating the stylesheet, reload the page to pick up the change.

## Files

| File | Purpose |
|---|---|
| `manifest.json` | Assets, setting and the loopback sidecar declaration (`proxy_auth: token-v1`) |
| `replyops.js` | Panel, tabs, revision timeline and context view (DOM via `textContent` only) |
| `replyops.css` | Styles scoped to `#replyops-panel` and `.ro-*` |
