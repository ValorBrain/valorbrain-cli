"""ValorBrain memory provider plugin for Hermes Agent.

Hybrid memory with composite scoring, graph traversal, and lifecycle
management. Tools go through the REST API; lifecycle hooks run either on the
hosted engine (REST) or through a local `valorbrain` binary (self-hosted).

Hosted (default path for customers):
  VALORBRAIN_HOOKS_MODE=hosted + VALORBRAIN_ENGINE_URL + a `vbm_` VALORBRAIN_API_TOKEN.
  The plugin never runs a local binary, even if one is on PATH or VALORBRAIN_BIN is set:
  every lifecycle hook goes to `POST /api/v1/hooks/run`, REST never falls back to
  127.0.0.1:VALORBRAIN_SERVE_PORT, and the tenant/user come from the token (no
  X-Tenant-ID / X-User-ID header).

Self-hosted (VALORBRAIN_HOOKS_MODE unset or "self-hosted"):
  valorbrain binary on PATH (or VALORBRAIN_BIN) runs the hooks; without a binary the
  hooks go to VALORBRAIN_ENGINE_URL when set. valorbrain serve running (or managed mode).

Config via environment variables:
  VALORBRAIN_HOOKS_MODE    — "hosted" or "self-hosted" (default: self-hosted). Where the
                             lifecycle hooks run; "hosted" pins the whole plugin to the engine
  VALORBRAIN_ENGINE_URL    — REST base of the engine (alias: VALORBRAIN_API_URL)
  VALORBRAIN_API_TOKEN     — bearer for the REST API (`vbm_` in hosted mode)
  VALORBRAIN_BIN           — Path to valorbrain binary (default: auto-detect on PATH; self-hosted only)
  VALORBRAIN_SERVE_PORT    — local REST API port (default: 7438; self-hosted only)
  VALORBRAIN_SERVE_MODE    — "external" (default) or "managed" (plugin starts/stops serve; self-hosted only)
  VALORBRAIN_PROFILE       — Retrieval profile: speed, balanced, deep (default: balanced)
  VALORBRAIN_EMBED_URL     — GPU embedding server URL (optional)
  VALORBRAIN_LLM_URL       — GPU LLM server URL (optional)
  VALORBRAIN_LLM_MODEL     — Model name sent to the GPU/cloud LLM endpoint (optional)
  VALORBRAIN_LLM_REASONING_EFFORT — Top-level reasoning_effort for supporting Chat Completions endpoints (optional)
  VALORBRAIN_LLM_NO_THINK  — Append /no_think to remote prompts; false disables it for standard OpenAI models (optional)
  VALORBRAIN_RERANK_URL    — GPU reranker server URL (optional)
  VALORBRAIN_RETRIEVE_TIMEOUT_S — Seconds the search tools (retrieve, similar, working_context)
                             wait for the engine's answer (default: 30, max 3600; the other tools keep 5)

What leaves the machine (PRD decision 18):
  VALORBRAIN_SEND_PROMPT     — "off" stops sending the prompt of each turn: no per-turn
                               recall (hook and REST fallback). Default on. Also:
                               `npx -y @valorbrain/connect --harness hermes --prompt off`.
  VALORBRAIN_SEND_TRANSCRIPT — hosted engine only: "on" uploads the session transcript to
                               the extraction hooks (decisions, handoff, compaction).
                               Default OFF: without it the transcript is neither written
                               nor sent, and those hooks do not run. Also:
                               `npx -y @valorbrain/connect --harness hermes --transcript on`.
  The variable wins over the choice saved in ~/.valorbrain/connect.json (harnesses.hermes).
  Self-hosted (local binary) keeps the transcript on the machine and always writes it.

Agent-context isolation:
  Hermes ``run_agent.py`` passes ``agent_context`` to ``initialize()``
  with one of "primary", "subagent", "cron", or "flush". Per the
  ``MemoryProvider`` ABC contract ("Providers should skip writes for
  non-primary contexts (cron system prompts would corrupt user
  representations)"), this plugin treats the read-side hooks
  (session-bootstrap, context-surfacing) as always safe but routes the
  write-side surfaces (transcript appends in ``sync_turn``, extraction
  in ``on_session_end`` and ``on_pre_compress``) through a primary-only
  guard. Non-primary contexts get retrieval but no vault writes.

Run kind (ADR-084, ``X-Run-Kind``):
  A ``cron`` ``agent_context`` and a oneshot/cron/batch/kanban/api session
  source send ``X-Run-Kind: routine``, a ``webhook`` source ``pipeline``, so
  the engine keeps that output out of other agents' feeds; a person's session
  sends none (the engine infers ``conversation``), nor do subagent, flush,
  tool or a2a (pieces of another run). An explicit ``VALORBRAIN_RUN_KIND``
  (conversation, routine or pipeline) always wins. ``VALORBRAIN_REQUESTED_BY`` and
  ``VALORBRAIN_AGENT_TEAM`` go out as ``X-Requested-By`` / ``X-Agent-Team``.
"""

from __future__ import annotations

import json
import logging
import math
import os
import shutil
import subprocess
import threading
import time
import urllib.parse
from pathlib import Path
from typing import Any, Dict, List, Optional

from agent.memory_provider import MemoryProvider

logger = logging.getLogger(__name__)

_DEFAULT_PORT = 7438

# Versão do contrato que este plugin implementa. Manter em sincronia com
# CONTRACT_VERSION em src/harness/contract.ts — tests/unit/hermes-plugin.test.ts
# falha se divergir. Vai no capabilities do register/heartbeat: é o que permite
# medir a adoção do contrato por harness (agent_runtimes.contract_declared_at).
_CONTRACT_VERSION = "8"

# Versão do pacote do plugin (plugin.yaml do catálogo do Hermes). O teste
# tests/unit/hermes-plugin.test.ts falha se divergir do manifest.
_PLUGIN_VERSION = "1.12.1"

# Teto do transcript enviado ao engine no caminho hospedado (o servidor corta em
# 8MB; cortamos antes para não empurrar payload grande por nada).
_HOOK_TRANSCRIPT_MAX_BYTES = 8 * 1024 * 1024
_HOOK_TIMEOUT = 30  # seconds — fast hooks (bootstrap, lifecycle)
_CONTEXT_SURFACING_TIMEOUT = 90  # seconds — retrieval hook can take ~60s on bench tenants
_REST_TIMEOUT = 5.0  # seconds — padrão das chamadas REST
_TRANSIENT_GATEWAY_STATUSES = frozenset({502, 503, 504, 521, 522, 524})
_TRANSIENT_RETRY_DELAYS = (0.2, 0.5)
_SAFE_RETRY_POST_PATHS = frozenset({
    "/api/v1/hooks/cue",
    "/api/v1/memory/prepare",
    "/api/v1/memory/retrieve",
    "/retrieve",
    "/search",
})
# As tools de busca (retrieve, similar, working_context) esperam mais: o POST
# /retrieve da produção levou 6,2 s na consulta do FB-0216, e com o teto de 5 s
# o plugin desistia com o engine no ar (FB-0216, FB-0226).
_RETRIEVE_TIMEOUT_ENV = "VALORBRAIN_RETRIEVE_TIMEOUT_S"
_RETRIEVE_TIMEOUT_DEFAULT = 30.0  # seconds
_RETRIEVE_TIMEOUT_MAX = 3600.0  # seconds — acima de ~9e9 o socket estoura (OverflowError)

_FLAG_ON = ("on", "1", "true", "yes")
_FLAG_OFF = ("off", "0", "false", "no")


def _privacy_flag(env_name: str, key: str, default: bool) -> bool:
    """One of the "what leaves the machine" switches (decision 18 of the PRD).

    The env var wins; then the `hermes` entry of ~/.valorbrain/connect.json,
    written by `npx -y @valorbrain/connect --harness hermes --prompt|--transcript`;
    then the default. Read on every use so a change applies on the next turn.
    """
    raw = (os.environ.get(env_name) or "").strip().lower()
    if raw in _FLAG_ON:
        return True
    if raw in _FLAG_OFF:
        return False
    try:
        with open(Path.home() / ".valorbrain" / "connect.json", "r") as fh:
            data = json.load(fh)
        entry = ((data or {}).get("harnesses") or {}).get("hermes") or {}
        value = entry.get(key) if isinstance(entry, dict) else None
    except Exception:
        value = None
    return value if isinstance(value, bool) else default


def _retrieve_timeout() -> float:
    """Teto, em segundos, das tools de busca: VALORBRAIN_RETRIEVE_TIMEOUT_S ou 30.

    Lido a cada chamada. Valor não numérico, zero, negativo, infinito ou acima
    de 3600 cai no padrão.
    """
    raw = (os.environ.get(_RETRIEVE_TIMEOUT_ENV) or "").strip()
    try:
        value = float(raw)
    except ValueError:
        return _RETRIEVE_TIMEOUT_DEFAULT
    if math.isfinite(value) and 0 < value <= _RETRIEVE_TIMEOUT_MAX:
        return value
    return _RETRIEVE_TIMEOUT_DEFAULT


# ---------------------------------------------------------------------------
# Identidade do cliente e auto-atualização (contrato "hooks que evoluem", C e D)
# ---------------------------------------------------------------------------

# Disparo do heal por tempo: o mesmo throttle do connect.
_HEAL_INTERVAL_S = 6 * 60 * 60
# Quantos pins já disparados o plugin lembra (um disparo por pin visto).
_HEAL_PIN_MEMORY = 8
# Rotas que levam os cabeçalhos D (contrato D).
_CLIENT_HEADER_PATHS = ("/api/v1/hooks/run", "/api/v1/runtimes/register")

_plugin_state_lock = threading.Lock()
_own_install_id: Optional[str] = None
_warned_no_launcher = False
# Filhos do heal ficam referenciados: o Popen coletado com o processo vivo só
# geraria ResourceWarning — o heal é destacado e ninguém espera por ele.
_heal_children: list = []
# Throttle do heal também na memória: com o estado não gravável, o arquivo
# não segura nada e cada resposta dispararia um heal.
_heal_mem: dict = {}
_warned_state_unwritable = False


def _is_install_id(value: Any) -> bool:
    """`install_id` do contrato: 32 hex minúsculos, aleatório, sem PII."""
    return (
        isinstance(value, str) and len(value) == 32
        and all(c in "0123456789abcdef" for c in value)
    )


def _plugin_state_path() -> Path:
    """Estado do próprio plugin (0600). O connect lê `install_id` daqui na migração."""
    return Path.home() / ".hermes" / "valorbrain-plugin-state.json"


def _read_plugin_state() -> dict:
    try:
        with open(_plugin_state_path(), "r") as fh:
            data = json.load(fh)
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def _salvage_install_id() -> Optional[str]:
    """Estado corrompido mas com o id legível: guarda o id (senão o engine
    veria uma instalação nova e duplicada)."""
    import re
    try:
        raw = _plugin_state_path().read_text(errors="replace")
    except Exception:
        return None
    m = re.search(r'"install_id"\s*:\s*"([0-9a-f]{32})"', raw)
    return m.group(1) if m else None


def _write_plugin_state(state: dict) -> bool:
    global _warned_state_unwritable
    path = _plugin_state_path()
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp = path.with_name(f"{path.name}.{os.getpid()}.tmp")
        fd = os.open(str(tmp), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w") as fh:
            json.dump(state, fh)
        os.replace(str(tmp), str(path))
        return True
    except Exception as e:
        if not _warned_state_unwritable:
            _warned_state_unwritable = True
            logger.info("valorbrain: plugin state not writable (%s); keeping it in memory", e)
        return False


def _install_id() -> str:
    """install_id do contrato D: a entrada `hermes` do connect.json; sem ela, o
    do próprio plugin (gerado uma vez). O connect.json nunca é escrito daqui."""
    global _own_install_id
    try:
        with open(Path.home() / ".valorbrain" / "connect.json", "r") as fh:
            data = json.load(fh)
        entry = ((data or {}).get("harnesses") or {}).get("hermes") or {}
        value = entry.get("install_id") if isinstance(entry, dict) else None
        if _is_install_id(value):
            return value
    except Exception:
        pass
    with _plugin_state_lock:
        if _own_install_id:
            return _own_install_id
        state = _read_plugin_state()
        if _is_install_id(state.get("install_id")):
            _own_install_id = state["install_id"]
            return _own_install_id
        salvaged = _salvage_install_id()
        if salvaged:
            logger.info("valorbrain: plugin state unreadable; kept its install_id")
            _own_install_id = salvaged
            state["install_id"] = salvaged
            _write_plugin_state(state)
            return _own_install_id
        import secrets
        _own_install_id = secrets.token_hex(16)
        state["install_id"] = _own_install_id
        _write_plugin_state(state)
        return _own_install_id


def _client_headers() -> dict:
    """Cabeçalhos D: quem é o cliente, para o engine registrar o que observa."""
    try:
        return {
            "X-ValorBrain-Client": f"hermes-plugin/{_PLUGIN_VERSION}",
            "X-ValorBrain-Harness": "hermes",
            "X-ValorBrain-Install": _install_id(),
        }
    except Exception:
        return {}


# ---------------------------------------------------------------------------
# Run kind, requester and team (ADR-084)
# ---------------------------------------------------------------------------

_RUN_KINDS = ("conversation", "routine", "pipeline")
# The engine's vocabulary (`runKindFromSignals`, src/hooks/run-authorship.ts).
# A subagent, a flush and a tool/a2a call are pieces of another run: they
# decide nothing.
_ROUTINE_AGENT_CONTEXTS = frozenset({"cron"})
# Session sources that run on their own schedule or as a one-shot call.
_ROUTINE_SESSION_SOURCES = frozenset({"oneshot", "cron", "batch", "kanban", "api"})
# Session sources an external system pushed.
_PIPELINE_SESSION_SOURCES = frozenset({"webhook"})
_REQUESTED_BY_MAX_CHARS = 120


def _header_value(raw: Optional[str], max_chars: int = 0) -> str:
    """Header-safe label: accents folded to ASCII ("João" → "Joao"; the engine
    decodes header bytes as latin-1, and the HTTP client refuses non-ASCII),
    anything else non-printable dropped, trimmed, capped at `max_chars`."""
    import unicodedata
    folded = unicodedata.normalize("NFKD", raw or "")
    v = "".join(c for c in folded if " " <= c <= "~").strip()
    if max_chars:
        v = v[:max_chars].strip()
    return v


def _explicit_run_kind() -> str:
    v = (os.environ.get("VALORBRAIN_RUN_KIND") or "").strip().lower()
    return v if v in _RUN_KINDS else ""


def _run_kind(agent_context: str, session_source: str) -> str:
    """The run kind this session declares: VALORBRAIN_RUN_KIND when valid, then
    `pipeline` for a webhook source, `routine` for a cron context or a
    oneshot/cron/batch/kanban/api source; '' otherwise."""
    explicit = _explicit_run_kind()
    if explicit:
        return explicit
    source = (session_source or "").strip().lower()
    if source in _PIPELINE_SESSION_SOURCES:
        return "pipeline"
    if (agent_context or "").strip().lower() in _ROUTINE_AGENT_CONTEXTS:
        return "routine"
    if source in _ROUTINE_SESSION_SOURCES:
        return "routine"
    return ""


def _attribution_headers(run_kind: str = "") -> dict:
    """X-Run-Kind (the explicit env wins over `run_kind`), X-Requested-By and
    X-Agent-Team, each only when known."""
    headers: dict = {}
    kind = _explicit_run_kind() or (run_kind if run_kind in _RUN_KINDS else "")
    if kind:
        headers["X-Run-Kind"] = kind
    requested_by = _header_value(os.environ.get("VALORBRAIN_REQUESTED_BY"), _REQUESTED_BY_MAX_CHARS)
    if requested_by:
        headers["X-Requested-By"] = requested_by
    team = _header_value(os.environ.get("VALORBRAIN_AGENT_TEAM"))
    if team:
        headers["X-Agent-Team"] = team
    return headers


def _heal_reason(state: dict, pin: Any, current: Any, now: float) -> Optional[str]:
    """Por que disparar o heal: um pin anunciado diferente do launcher
    instalado (uma vez por pin) ou 6 h desde o último disparo; senão None."""
    healed = state.get("healed_pins") if isinstance(state.get("healed_pins"), list) else []
    if isinstance(pin, str) and pin and pin != current and pin not in healed:
        return "pin"
    last = state.get("last_heal_at")
    if not isinstance(last, (int, float)) or now - last >= _HEAL_INTERVAL_S:
        return "interval"
    return None


def _record_heal(state: dict, reason: str, pin: Any, now: float) -> dict:
    nxt = dict(state)
    nxt["last_heal_at"] = now
    if reason == "pin" and isinstance(pin, str):
        seen = [p for p in (nxt.get("healed_pins") or []) if isinstance(p, str) and p != pin]
        nxt["healed_pins"] = (seen + [pin])[-_HEAL_PIN_MEMORY:]
    return nxt


def _merge_heal(file_state: dict, mem: dict) -> dict:
    """O estado do arquivo com o throttle da memória por cima: vale o disparo
    mais recente e a união dos pins já disparados."""
    out = dict(file_state)
    last_f, last_m = file_state.get("last_heal_at"), mem.get("last_heal_at")
    nums = [v for v in (last_f, last_m) if isinstance(v, (int, float))]
    if nums:
        out["last_heal_at"] = max(nums)
    pins = [p for p in (file_state.get("healed_pins") or []) if isinstance(p, str)]
    pins += [p for p in (mem.get("healed_pins") or []) if isinstance(p, str) and p not in pins]
    if pins:
        out["healed_pins"] = pins[-_HEAL_PIN_MEMORY:]
    return out


def _maybe_heal(response: Any) -> None:
    """Auto-atualização (contrato C). Com `node` (ou `bun`) no PATH e o launcher
    do connect instalado, um pin novo na resposta ou 6 h disparam
    `launcher.mjs heal --harness=hermes`, destacado: o connect reescreve o
    plugin a partir do manifesto assinado e o Hermes carrega a versão nova no
    próximo início. Sem runtime ou sem launcher, nada: o plugin segue
    reportando a versão (o engine o mostra como atrasado). Só no modo
    hospedado (VALORBRAIN_HOOKS_MODE=hosted): um plugin self-hosted contra um
    engine remoto não recebe o manifesto hospedado."""
    global _warned_no_launcher, _heal_mem
    if not _hosted_mode():
        return
    try:
        pin = None
        if isinstance(response, dict) and isinstance(response.get("client_pin"), dict):
            pin = response["client_pin"].get("version")
        connect_dir = Path.home() / ".valorbrain" / "bin" / "connect"
        try:
            with open(connect_dir / "current.json", "r") as fh:
                current = (json.load(fh) or {}).get("version")
        except Exception:
            current = None
        now = time.time()
        with _plugin_state_lock:
            state = _merge_heal(_read_plugin_state(), _heal_mem)
            reason = _heal_reason(state, pin, current, now)
            if not reason:
                return
            launcher = connect_dir / "launcher.mjs"
            runtime = shutil.which("node") or shutil.which("bun")
            if not runtime or not launcher.is_file():
                if not _warned_no_launcher:
                    _warned_no_launcher = True
                    logger.info(
                        "valorbrain: auto-update skipped (%s) — run: npx -y @valorbrain/connect --harness hermes",
                        "no node/bun on PATH" if not runtime else "no launcher at ~/.valorbrain/bin/connect",
                    )
                return
            # Recolhe os que já terminaram (poll() lê o código de saída).
            _heal_children[:] = [c for c in _heal_children if c.poll() is None]
            _heal_children.append(subprocess.Popen(
                [runtime, str(launcher), "heal", "--harness=hermes"],
                stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                start_new_session=True, close_fds=True,
            ))
            nxt = _record_heal(state, reason, pin, now)
            _heal_mem = {"last_heal_at": nxt["last_heal_at"], "healed_pins": list(nxt.get("healed_pins") or [])}
            _write_plugin_state(nxt)
        logger.info("valorbrain: auto-update heal spawned (%s%s)", reason, f" pin={str(pin)[:32]}" if reason == "pin" else "")
    except Exception as e:
        logger.debug("valorbrain: auto-update heal failed: %s", e)

# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------

# Where the lifecycle hooks run. "hosted" = always on the engine via REST, never a
# local binary; anything else (unset included) = self-hosted: binary first, then
# the engine when VALORBRAIN_ENGINE_URL is set. Explicit because the binary on PATH
# used to decide alone: a hosted install on a machine that also had the engine
# binary (the engine host itself) silently ran self-hosted.
_HOOKS_MODE_ENV = "VALORBRAIN_HOOKS_MODE"
_HOOKS_MODE_HOSTED = "hosted"
_HOOKS_MODE_SELF_HOSTED = "self-hosted"


def _hosted_mode() -> bool:
    """VALORBRAIN_HOOKS_MODE=hosted. Read on every use, like the privacy flags."""
    return (os.environ.get(_HOOKS_MODE_ENV) or "").strip().lower() == _HOOKS_MODE_HOSTED


def _engine_url() -> Optional[str]:
    """REST base of the engine from VALORBRAIN_ENGINE_URL (or VALORBRAIN_API_URL)."""
    url = os.environ.get("VALORBRAIN_ENGINE_URL") or os.environ.get("VALORBRAIN_API_URL")
    return url.rstrip("/") if url else None


def _find_valorbrain_bin() -> Optional[str]:
    """Find the valorbrain binary. Check env (VALORBRAIN_BIN, then CLAWMEM_BIN
    for backward compat), then PATH. Falls back to legacy `clawmem` name.

    Hosted mode never has a binary: every `self._bin` comes from here, so this is
    the single gate that keeps hosted from shelling out (hooks and managed serve).
    """
    if _hosted_mode():
        return None
    for env_name in ("VALORBRAIN_BIN", "CLAWMEM_BIN"):
        env_bin = os.environ.get(env_name)
        if env_bin and os.path.isfile(env_bin) and os.access(env_bin, os.X_OK):
            return env_bin
    return shutil.which("valorbrain") or shutil.which("clawmem")


def _slugify_agent(name: str) -> str:
    import re
    import unicodedata
    s = unicodedata.normalize("NFKD", (name or "").strip().lower())
    s = "".join(c for c in s if not unicodedata.combining(c))
    s = re.sub(r"[^a-z0-9]+", "-", s).strip("-")
    return (s[:64] if s else "agent")


def _session_source(platform: str) -> str:
    """Hermes' label for who drives this session (``agent/session_source.py``):
    ``oneshot`` for ``hermes chat -q``/``-z``, ``cron``, ``telegram``, ``cli``, ...

    The engine's decision extractor writes a keyed fact only from a person's
    session (FB-0205, ``src/hooks/run-authorship.ts``); this is the signal that
    tells a one-shot run, whose "user" turn is somebody's program, from a chat.
    A Hermes without the helper gets the same rule over the env it reads.
    """
    try:
        from agent.session_source import session_source_for  # type: ignore[import-not-found]
        return str(session_source_for(platform) or "")
    except Exception:
        pass
    source = (os.environ.get("HERMES_SESSION_SOURCE") or "").strip()
    if os.environ.get("HERMES_SINGLE_QUERY_SESSION") == "1" and not source and (platform or "cli") == "cli":
        return "oneshot"
    return source or platform or ""


def _resolve_source_agent() -> str:
    """Stable persona/agent slug for attribution (multi-tenant safe).

    Priority:
      1. VALORBRAIN_SOURCE_AGENT if set and not a generic placeholder
      2. Hermes profile directory name (…/profiles/<slug>)
      3. HERMES_PROFILE / HERMES_AGENT_PROFILE env
      4. fallback ``hermes``
    """
    generic = {"", "hermes", "hermes-plugin", "unknown", "agent", "mcp-http"}
    raw = (os.environ.get("VALORBRAIN_SOURCE_AGENT") or "").strip()
    if raw and raw.lower() not in generic:
        return _slugify_agent(raw)

    hermes_home = (os.environ.get("HERMES_HOME") or "").rstrip("/")
    if "/profiles/" in hermes_home:
        slug = hermes_home.rsplit("/profiles/", 1)[-1].split("/")[0]
        if slug:
            return _slugify_agent(slug)

    for key in ("HERMES_PROFILE", "HERMES_AGENT_PROFILE", "HERMES_AGENT_NAME"):
        v = (os.environ.get(key) or "").strip()
        if v:
            return _slugify_agent(v)

    return _slugify_agent(raw) if raw else "hermes"


def _run_hook(bin_path: str, hook_name: str, hook_input: dict,
              timeout: int = _HOOK_TIMEOUT, env_extra: Optional[dict] = None) -> Optional[str]:
    """Shell out to valorbrain hook <name>. Returns stdout or None on failure."""
    proc: Optional[subprocess.Popen[str]] = None
    try:
        env = {**os.environ, **(env_extra or {})}
        # Match in-hook timeout so the child self-exits before we SIGKILL.
        env.setdefault(
            "VALORBRAIN_HOOK_TIMEOUT_MS",
            str(max(5, (timeout - 2)) * 1000),
        )
        proc = subprocess.Popen(
            [bin_path, "hook", hook_name],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            env=env,
            start_new_session=True,
        )
        try:
            stdout, stderr = proc.communicate(
                input=json.dumps(hook_input),
                timeout=timeout,
            )
        except subprocess.TimeoutExpired:
            # Kill the whole hook process group — a timed-out parent must not
            # leave bun hooks spinning at 100% CPU for tens of minutes.
            try:
                import os as _os
                import signal as _signal
                _os.killpg(proc.pid, _signal.SIGKILL)
            except Exception:
                proc.kill()
            proc.communicate()
            logger.debug("valorbrain hook %s timed out after %ds (killed)", hook_name, timeout)
            return None
        if proc.returncode == 0:
            return stdout
        logger.debug(
            "valorbrain hook %s exited %d: %s",
            hook_name,
            proc.returncode,
            (stderr or "")[:300],
        )
        return None
    except Exception as e:
        if proc is not None and proc.poll() is None:
            try:
                import os as _os
                import signal as _signal
                _os.killpg(proc.pid, _signal.SIGKILL)
            except Exception:
                proc.kill()
        logger.debug("valorbrain hook %s failed: %s", hook_name, e)
        return None


def _engine_base_url(port: int) -> Optional[str]:
    """Remote engine URL when set; otherwise local valorbrain serve.

    Hosted mode has no local fallback: without VALORBRAIN_ENGINE_URL it is None
    (the call fails as a config error) instead of hitting 127.0.0.1:<port>.
    """
    url = _engine_url()
    if url:
        return url
    if _hosted_mode():
        return None
    return f"http://127.0.0.1:{port}"


def _runtime_seed() -> Optional[str]:
    """Semente estável da chave de runtime.

    Tenant quando houver; senão o prefixo do token (modo hospedado: o engine
    deriva o tenant do bearer e o prefixo já aparece no dashboard). Sem nenhum
    dos dois não há o que registrar. No modo hospedado só o token conta: o
    VALORBRAIN_TENANT_ID do host do engine não identifica este cliente.
    """
    token = (os.environ.get("VALORBRAIN_API_TOKEN") or "").strip()
    if _hosted_mode():
        return token[:12] if token else None
    tenant_id = (
        os.environ.get("VALORBRAIN_TENANT_ID")
        or os.environ.get("VALORBRAIN_DEFAULT_TENANT_ID")
    )
    if tenant_id:
        return tenant_id
    return token[:12] if token else None


def _error_kind(status: int) -> str:
    """Status HTTP → família de causa. O resto é 'http'."""
    if status == 401:
        return "unauthorized"
    if status == 403:
        return "forbidden"
    if status == 404:
        return "not_found"
    return "http"


def _rest_actionable_error(kind: str, detail: str, url: str = "",
                           status: Optional[int] = None,
                           timeout_s: Optional[float] = None,
                           method: str = "", timeout_env: str = "") -> str:
    """Mensagem que o agente pode agir, não o rótulo que sobrou (FB-0100).

    O relato era "ValorBrain REST API unreachable" com o MCP funcionando ao
    lado: o texto não dizia se faltava token, se a rota mudou ou se o engine
    estava fora do ar — e o agente que não sabe qual dos três é não tem o que
    corrigir. Aqui cada caso vira instrução.
    """
    if kind == "unauthorized":
        return (
            "ValorBrain REST recusou a chamada (401): sem VALORBRAIN_API_TOKEN ou "
            "token expirado/revogado. Não é problema de rede — o engine respondeu."
        )
    if kind == "forbidden":
        return (
            "ValorBrain REST recusou a chamada (403): token sem escopo para esta "
            "operação ou tenant fora do token. O engine respondeu; faltou permissão."
        )
    if kind == "not_found":
        return (
            f"ValorBrain REST respondeu 404 para {url or 'a rota chamada'}: a rota "
            "não existe nesta versão do engine (verifique se o cliente está mais "
            "antigo que o engine)."
        )
    if kind == "http":
        return (
            f"ValorBrain REST respondeu {status} em {url or 'a chamada'}: o engine "
            f"está no ar e deu erro. Detalhe: {detail}"
        )
    if kind == "transport":
        return (
            f"ValorBrain REST inacessível em {url or f'127.0.0.1:{_DEFAULT_PORT}'}: "
            f"{detail}. Se o engine é hospedado, VALORBRAIN_ENGINE_URL não está "
            "apontando para ele; se é local, o processo `valorbrain serve` não está "
            "ouvindo nessa porta."
        )
    if kind == "timeout":
        # FB-0216/FB-0226: caía em `transport`, que manda conferir a URL e o
        # `valorbrain serve` quando o engine só estava demorando. O próximo
        # passo depende da chamada: só as tools de busca têm teto ajustável
        # (`timeout_env`), e uma escrita que estourou pode ter sido aplicada.
        limit = f"{timeout_s:g} s" if timeout_s else "o tempo limite"
        msg = (
            f"ValorBrain REST não respondeu a tempo: o engine em {url or 'a chamada'} "
            f"aceitou a conexão mas não respondeu em {limit}. Não é problema de "
            "configuração: a conexão foi aceita, então a URL e a porta muito "
            "provavelmente estão certas."
        )
        if timeout_env:
            return msg + f" Tente de novo; se a consulta for pesada, aumente {timeout_env} (hoje {limit})."
        if method == "POST":
            return msg + " A escrita pode ter sido aplicada: confira antes de repetir."
        return msg + (
            f" Tente de novo; {limit} é o teto fixo desta chamada, e se repetir o "
            "engine está sobrecarregado."
        )
    return f"ValorBrain REST falhou: {detail}"


def _docid_segment(docid: Any) -> str:
    """A docid as ONE path segment of a URL.

    memory_used documents docids as '#ab12cd', and a raw '#' starts the URL fragment: the
    client drops it and the engine received GET /documents/ ("Document not found", FB-0363).
    Everything outside the unreserved set is percent-encoded, '/' and '?' included, so a
    docid can never add a segment or a query. Surrounding whitespace is stripped.
    """
    return urllib.parse.quote(str(docid).strip(), safe="")


def _rest_call_detail(port: int, method: str, path: str,
                      body: Optional[dict] = None, timeout: float = _REST_TIMEOUT,
                      raw: bool = False, run_kind: str = ""):
    """`_rest_call` com o motivo da falha. Devolve (data, err).

    `err` é None em sucesso; caso contrário um dict {kind, detail, url, status}:
      transport  — ninguém respondeu (conexão recusada, DNS, timeout de conexão)
      timeout    — conectou, mas o engine não respondeu dentro do teto; o dict
                   leva `timeout_s` e `method` (FB-0216)
      http       — o engine respondeu com status >= 400
      decode     — resposta 2xx que não é JSON
    A separação é o conserto de FB-0100: antes, 401 e 404 e recusa de conexão
    viravam o mesmo `None` e saíam como "REST API unreachable".
    """
    out: list = [None]
    data = _rest_call(port, method, path, body=body, timeout=timeout, raw=raw, _out=out, run_kind=run_kind)
    return data, out[0]


def _tool_call_error(err: Optional[dict], timeout_env: str = "") -> str:
    """Corpo de erro de tool a partir do detalhe da chamada REST.

    `timeout_env`: a env que regula o teto desta tool (só as de busca têm).
    """
    if not err:
        return json.dumps({"error": "ValorBrain REST API unreachable"})
    return json.dumps(
        {
            "error": _rest_actionable_error(
                err.get("kind", "http"), err.get("detail", ""),
                err.get("url", ""), err.get("status"), timeout_s=err.get("timeout_s"),
                method=err.get("method", ""), timeout_env=timeout_env,
            ),
            "status": err.get("status"),
            "kind": err.get("kind"),
        }
    )


def _rest_call(port: int, method: str, path: str,
               body: Optional[dict] = None, timeout: float = _REST_TIMEOUT,
               raw: bool = False, _out: Optional[list] = None, run_kind: str = ""):
    """Call the ValorBrain REST API. Parsed JSON, raw text (raw=True), or None.

    Multi-tenant headers:
      X-Tenant-ID    — from VALORBRAIN_TENANT_ID env (engine scopes data
                       to this tenant via RLS when running as valorbrain_app).
                       Self-hosted only.
      X-User-ID      — from VALORBRAIN_USER_ID env. Self-hosted only.
      X-Source-Agent — defaults to 'hermes-plugin' so the engine can attribute
                       writes to this client.
      X-Source-System — from VALORBRAIN_SOURCE_SYSTEM env, defaults 'hermes'.
      X-Run-Kind / X-Requested-By / X-Agent-Team — `_attribution_headers`:
                       `run_kind` is the session's (the provider passes it),
                       VALORBRAIN_RUN_KIND wins over it.

    Hosted mode (VALORBRAIN_HOOKS_MODE=hosted) sends neither X-Tenant-ID nor
    X-User-ID: the `vbm_` token decides tenant and user. Those env vars are the
    engine host's (an admin key's tenant); forwarding them would let a host value
    disagree with the token, and only the platform credential honors the headers.

    Com `_out` (lista de uma posição), recebe {kind, detail, url, status} no
    lugar de None como metadado da falha (no `timeout`, também `timeout_s` e
    `method`) — o chamador decide se usa.
    """
    headers: dict = {"Content-Type": "application/json"}
    token = os.environ.get("VALORBRAIN_API_TOKEN")
    if token:
        headers["Authorization"] = f"Bearer {token}"

    if not _hosted_mode():
        tenant_id = os.environ.get("VALORBRAIN_TENANT_ID") or os.environ.get("VALORBRAIN_DEFAULT_TENANT_ID")
        if tenant_id:
            headers["X-Tenant-ID"] = tenant_id

        user_id = os.environ.get("VALORBRAIN_USER_ID")
        if user_id:
            headers["X-User-ID"] = user_id

    source_agent = _resolve_source_agent()
    headers["X-Source-Agent"] = source_agent

    source_system = os.environ.get("VALORBRAIN_SOURCE_SYSTEM", "hermes")
    headers["X-Source-System"] = source_system
    headers.update(_attribution_headers(run_kind))

    # Contrato D: hooks/run e runtimes/register dizem quem é o cliente.
    if path.split("?", 1)[0] in _CLIENT_HEADER_PATHS:
        headers.update(_client_headers())

    base = _engine_base_url(port)

    def _fail(kind: str, detail: str, status: Optional[int] = None):
        url = f"{base}{path}" if base else path
        logger.debug("ValorBrain REST %s %s failed (%s/%s): %s", method, path, kind, status, detail)
        if _out is not None:
            _out[0] = {"kind": kind, "detail": detail, "url": url, "status": status}
            if kind == "timeout":
                _out[0]["timeout_s"] = timeout
                _out[0]["method"] = method
        return None

    if base is None:
        return _fail(
            "config",
            f"{_HOOKS_MODE_ENV}=hosted sem VALORBRAIN_ENGINE_URL: configure a base REST "
            "do engine hospedado (o modo hospedado não usa 127.0.0.1)",
        )

    def _ok(payload_text: str):
        if raw:
            return payload_text
        try:
            return json.loads(payload_text)
        except json.JSONDecodeError as e:
            return _fail("decode", f"resposta 2xx que não é JSON: {e}")

    bare_path = path.split("?", 1)[0]
    idempotent = method == "GET" or bare_path in _SAFE_RETRY_POST_PATHS
    retry_delays = _TRANSIENT_RETRY_DELAYS
    deadline = time.monotonic() + float(timeout)

    def _is_conn_refused(exc: Exception) -> bool:
        msg = str(exc)
        return "Connection refused" in msg or "ECONNREFUSED" in msg or "Errno 111" in msg

    try:
        import httpx
    except ImportError:
        # Fallback to urllib for zero-dependency operation
        import socket
        import urllib.request
        import urllib.error
        url = f"{base}{path}"
        for attempt in range(len(retry_delays) + 1):
            remaining = max(0.2, deadline - time.monotonic())
            req = urllib.request.Request(
                url,
                data=json.dumps(body).encode() if body else None,
                headers=headers,
                method=method,
            )
            try:
                with urllib.request.urlopen(req, timeout=remaining) as resp:
                    return _ok(resp.read().decode())
            except urllib.error.HTTPError as e:
                try:
                    detail = e.read().decode()[:200]
                except Exception:
                    detail = ""
                if (
                    idempotent
                    and e.code in _TRANSIENT_GATEWAY_STATUSES
                    and attempt < len(retry_delays)
                    and (deadline - time.monotonic()) >= 0.45
                ):
                    time.sleep(min(retry_delays[attempt], (deadline - time.monotonic()) / 3.0))
                    continue
                kind = _error_kind(e.code)
                return _fail(kind, detail or str(e), e.code)
            except (TimeoutError, socket.timeout) as e:
                return _fail("timeout", f"{type(e).__name__}: {e}")
            except (urllib.error.URLError, Exception) as e:
                if (
                    (_is_conn_refused(e) or idempotent)
                    and attempt < len(retry_delays)
                    and (deadline - time.monotonic()) >= 0.45
                ):
                    time.sleep(min(retry_delays[attempt], (deadline - time.monotonic()) / 3.0))
                    continue
                return _fail("transport", str(e))

    for attempt in range(len(retry_delays) + 1):
        remaining = max(0.2, deadline - time.monotonic())
        try:
            # Teto maior (tools de busca, hooks, register) vale para a resposta; a
            # conexão fica em até 5 s, e ninguém atendendo falha rápido (FB-0216).
            client = httpx.Client(timeout=httpx.Timeout(remaining, connect=min(remaining, _REST_TIMEOUT)))
            try:
                if method == "GET":
                    resp = client.get(f"{base}{path}", headers=headers)
                else:
                    resp = client.post(
                        f"{base}{path}",
                        json=body or {},
                        headers=headers,
                    )
            finally:
                client.close()
        except (httpx.ReadTimeout, httpx.WriteTimeout) as e:
            # Conectou, mas o engine não respondeu dentro do teto (FB-0216).
            return _fail("timeout", f"{type(e).__name__}: {e}")
        except Exception as e:
            # Ninguém respondeu: conexão recusada, DNS, timeout de conexão.
            if (
                (_is_conn_refused(e) or idempotent)
                and attempt < len(retry_delays)
                and (deadline - time.monotonic()) >= 0.45
            ):
                time.sleep(min(retry_delays[attempt], (deadline - time.monotonic()) / 3.0))
                continue
            return _fail("transport", f"{type(e).__name__}: {e}")

        status = resp.status_code
        if (
            idempotent
            and status in _TRANSIENT_GATEWAY_STATUSES
            and attempt < len(retry_delays)
            and (deadline - time.monotonic()) >= 0.45
        ):
            time.sleep(min(retry_delays[attempt], (deadline - time.monotonic()) / 3.0))
            continue
        if status >= 400:
            return _fail(_error_kind(status), resp.text[:200], status)
        try:
            return _ok(resp.text)
        except Exception as e:
            return _fail("decode", f"{type(e).__name__}: {e}", status)
    return _fail("transport", "exhausted transient retries")


def _extract_context(hook_output: str) -> str:
    """Extract additionalContext from hook JSON output."""
    if not hook_output:
        return ""
    try:
        parsed = json.loads(hook_output.strip().split("\n")[-1])
        hso = parsed.get("hookSpecificOutput", {})
        return hso.get("additionalContext", "")
    except (json.JSONDecodeError, IndexError):
        return ""


# ---------------------------------------------------------------------------
# Tool schemas
# ---------------------------------------------------------------------------

RETRIEVE_SCHEMA = {
    "name": "valorbrain_retrieve",
    "description": (
        "Search long-term memory with auto-routing. Handles keyword, semantic, "
        "causal, and timeline queries automatically. Use for recalling past "
        "decisions, preferences, session history, and learned patterns."
    ),
    "parameters": {
        "type": "object",
        "properties": {
            "query": {"type": "string", "description": "Search query."},
            "limit": {"type": "integer", "description": "Max results (default: 10)."},
        },
        "required": ["query"],
    },
}

GET_SCHEMA = {
    "name": "valorbrain_get",
    "description": (
        "Retrieve full content of a memory document by its docid (6-char hex prefix)."
    ),
    "parameters": {
        "type": "object",
        "properties": {
            "docid": {"type": "string", "description": "Document ID (6-char hex prefix)."},
        },
        "required": ["docid"],
    },
}

SESSION_LOG_SCHEMA = {
    "name": "valorbrain_session_log",
    "description": "List recent session summaries for cross-session context.",
    "parameters": {
        "type": "object",
        "properties": {
            "limit": {"type": "integer", "description": "Number of sessions (default: 5)."},
        },
    },
}

TIMELINE_SCHEMA = {
    "name": "valorbrain_timeline",
    "description": "Show temporal context around a document — what was created before and after.",
    "parameters": {
        "type": "object",
        "properties": {
            "docid": {"type": "string", "description": "Document ID (6-char hex prefix)."},
            "before": {"type": "integer", "description": "Docs before (default: 5)."},
            "after": {"type": "integer", "description": "Docs after (default: 5)."},
        },
        "required": ["docid"],
    },
}

SIMILAR_SCHEMA = {
    "name": "valorbrain_similar",
    "description": "Find documents semantically similar to a given document.",
    "parameters": {
        "type": "object",
        "properties": {
            "docid": {"type": "string", "description": "Document ID (6-char hex prefix)."},
            "limit": {"type": "integer", "description": "Max results (default: 5)."},
        },
        "required": ["docid"],
    },
}

# --- v1.1.0 additions: tools that the MCP server gained 2026-07-28/29 ---

STORE_SCHEMA = {
    "name": "valorbrain_store",
    "description": (
        "Save a structured memory (decision, observation, milestone, etc.) "
        "to ValorBrain via REST. Use for facts that should survive across sessions."
    ),
    "parameters": {
        "type": "object",
        "properties": {
            "type": {"type": "string", "description": "Memory type: decision|observation|problem|milestone|lesson|note"},
            "title": {"type": "string", "description": "Short title (5-200 chars)."},
            "content": {"type": "string", "description": "Full content in markdown."},
            "collection": {"type": "string", "description": "Collection name (default: memories)."},
            "tags": {"type": "array", "items": {"type": "string"}, "description": "Optional tags."},
        },
        "required": ["type", "title", "content"],
    },
}

HEALTH_SCHEMA = {
    "name": "valorbrain_health",
    "description": (
        "Check ValorBrain memory health: open proposals, conflicts, "
        "high-priority items, and canonical sources with drift."
    ),
    "parameters": {
        "type": "object",
        "properties": {
            "limit": {"type": "integer", "description": "Max high-priority proposals (default: 3)."},
        },
    },
}

WORKING_CONTEXT_SCHEMA = {
    "name": "valorbrain_working_context",
    "description": (
        "One-shot stable facts + recent decisions + optional session scratchpad. "
        "Prefer this at session start instead of multiple retrieve calls."
    ),
    "parameters": {
        "type": "object",
        "properties": {},
    },
}

# FB-0003: o canal de feedback existia só no MCP; o namespace tipado do Hermes
# (que fala REST) não o expunha. submit abre um FB-XXXX; check acompanha.
FEEDBACK_SCHEMA = {
    "name": "valorbrain_feedback",
    "description": (
        "Report a ValorBrain product defect (empty/wrong memory_retrieve, ranking noise, "
        "missing capability, verified fix as praise) or track a submitted one. "
        "Not for bugs in your own harness/CLI/editor — those belong to their projects."
    ),
    "parameters": {
        "type": "object",
        "properties": {
            "action": {"type": "string", "enum": ["submit", "check"], "description": "submit a new FB or check status."},
            "title": {"type": "string", "description": "submit: short title (5-200 chars)."},
            "description": {"type": "string", "description": "submit: what happened / expected / steps."},
            "category": {"type": "string", "description": "submit: bug|feature|question|improvement|praise|feedback."},
            "priority": {"type": "string", "description": "submit: low|normal|high|critical."},
            "feedback_id": {"type": "string", "description": "check: FB-XXXX or 'all'."},
        },
        "required": ["action"],
    },
}


# ---------------------------------------------------------------------------
# MemoryProvider implementation
# ---------------------------------------------------------------------------

class ValorBrainProvider(MemoryProvider):
    """ValorBrain memory provider for Hermes Agent."""

    def __init__(self):
        self._bin: Optional[str] = None
        self._port: int = _DEFAULT_PORT
        self._session_id: str = ""
        self._transcript_path: str = ""
        self._hermes_home: str = ""
        self._serve_mode: str = "external"
        self._serve_proc: Optional[subprocess.Popen] = None
        self._env_extra: dict = {}
        # Agent-context isolation. "primary" = full read+write; everything else
        # ("subagent", "cron", "flush") = reads OK, writes suppressed. See file
        # docstring for the ABC contract this implements.
        self._agent_context: str = "primary"
        # Hermes session source (`_session_source`), sent with the extraction
        # hooks so the engine can tell a person's session from a one-shot run.
        self._session_source: str = ""
        # X-Run-Kind this session declares (`_run_kind`); '' = not known.
        self._run_kind: str = ""

        # Prefetch state (generation counter prevents stale overwrites)
        self._prefetch_result: str = ""
        self._prefetch_result_gen: int = 0  # generation of stored result
        self._prefetch_generation: int = 0  # latest queued generation
        self._prefetch_consumed_gen: int = 0  # last generation consumed by prefetch()
        self._prefetch_lock = threading.Lock()
        self._prefetch_thread: Optional[threading.Thread] = None

        # Bootstrap context (consumed on first prefetch)
        self._bootstrap_context: str = ""

        # Persistent runtime registry (Multica-style)
        self._runtime_key: Optional[str] = None
        self._runtime_id: Optional[str] = None
        self._last_runtime_hb: float = 0.0

        # Pós-compactação: marcado em on_pre_compress, consumido no próximo
        # prefetch (o canal de injeção do provider substitui o SessionStart
        # matcher "compact" do Claude Code).
        self._postcompact_pending: bool = False

    @property
    def name(self) -> str:
        return "valorbrain"

    # -- Config ----------------------------------------------------------------

    def get_config_schema(self) -> List[Dict[str, Any]]:
        return [
            {
                "key": "hooks_mode",
                "description": "Where lifecycle hooks run: 'hosted' (always the engine via REST, never a local binary) or 'self-hosted' (local valorbrain binary first)",
                "default": _HOOKS_MODE_SELF_HOSTED,
                "choices": [_HOOKS_MODE_SELF_HOSTED, _HOOKS_MODE_HOSTED],
                "env_var": _HOOKS_MODE_ENV,
            },
            {
                "key": "serve_port",
                "description": "ValorBrain REST API port",
                "default": str(_DEFAULT_PORT),
                "env_var": "VALORBRAIN_SERVE_PORT",
            },
            {
                "key": "serve_mode",
                "description": "Server mode: 'external' (you run valorbrain serve) or 'managed' (plugin manages it)",
                "default": "external",
                "choices": ["external", "managed"],
                "env_var": "VALORBRAIN_SERVE_MODE",
            },
            {
                "key": "profile",
                "description": "Retrieval profile: speed (BM25 only), balanced (hybrid), deep (full pipeline)",
                "default": "balanced",
                "choices": ["speed", "balanced", "deep"],
                "env_var": "VALORBRAIN_PROFILE",
            },
            {
                "key": "bin_path",
                "description": "Path to valorbrain binary (auto-detected if on PATH; ignored in hosted mode)",
                "env_var": "VALORBRAIN_BIN",
            },
            {
                "key": "embed_url",
                "description": "GPU embedding server URL (e.g., http://localhost:8088)",
                "secret": False,
                "env_var": "VALORBRAIN_EMBED_URL",
            },
            {
                "key": "llm_url",
                "description": "GPU LLM server URL (e.g., http://localhost:8089)",
                "secret": False,
                "env_var": "VALORBRAIN_LLM_URL",
            },
            {
                "key": "llm_model",
                "description": "Model name sent to the GPU LLM server (e.g., qwen3, gpt-5.4-mini)",
                "secret": False,
                "env_var": "VALORBRAIN_LLM_MODEL",
            },
            {
                "key": "llm_reasoning_effort",
                "description": "Optional top-level reasoning_effort for Chat Completions endpoints that support it",
                "secret": False,
                "env_var": "VALORBRAIN_LLM_REASONING_EFFORT",
            },
            {
                "key": "llm_no_think",
                "description": "Append /no_think to remote LLM prompts; disable for standard OpenAI models",
                "secret": False,
                "env_var": "VALORBRAIN_LLM_NO_THINK",
            },
        ]

    # -- Core lifecycle --------------------------------------------------------

    def is_available(self) -> bool:
        """Disponível com binário local (hooks) OU engine remoto configurado.

        Hospedado não tem binário `valorbrain`: com VALORBRAIN_ENGINE_URL (ou
        VALORBRAIN_API_URL) + VALORBRAIN_API_TOKEN o provider roda tools,
        registro e os hooks de ciclo de vida no engine. Com
        VALORBRAIN_HOOKS_MODE=hosted só o engine conta (binário no PATH não).
        """
        if _find_valorbrain_bin() is not None:
            return True
        return _engine_url() is not None

    def initialize(self, session_id: str, **kwargs) -> None:
        self._bin = _find_valorbrain_bin()
        hosted = _hosted_mode()
        if not self._bin and not self._remote_engine():
            if hosted:
                logger.warning(
                    "valorbrain: %s=hosted sem VALORBRAIN_ENGINE_URL — provider disabled",
                    _HOOKS_MODE_ENV,
                )
            else:
                logger.warning("valorbrain binary not found on PATH — provider disabled")
            return
        if hosted:
            token = (os.environ.get("VALORBRAIN_API_TOKEN") or "").strip()
            if not token.startswith("vbm_"):
                logger.warning(
                    "valorbrain: %s=hosted espera um token vbm_ em VALORBRAIN_API_TOKEN — "
                    "o tenant vem do token e o plugin não envia X-Tenant-ID",
                    _HOOKS_MODE_ENV,
                )
            logger.info("valorbrain: modo hospedado — hooks via POST /api/v1/hooks/run, sem binário local")
        elif not self._bin:
            logger.info("valorbrain: sem binário local — hooks via engine remoto (POST /api/v1/hooks/run)")

        self._session_id = session_id
        try:
            self._port = int(os.environ.get("VALORBRAIN_SERVE_PORT", _DEFAULT_PORT))
        except (ValueError, TypeError):
            self._port = _DEFAULT_PORT
        self._serve_mode = os.environ.get("VALORBRAIN_SERVE_MODE", "external")
        self._hermes_home = kwargs.get("hermes_home", str(Path.home() / ".hermes"))
        self._agent_context = str(kwargs.get("agent_context", "primary") or "primary")
        self._session_source = _session_source(str(kwargs.get("platform") or ""))
        self._run_kind = _run_kind(self._agent_context, self._session_source)
        if self._agent_context != "primary":
            logger.info(
                "valorbrain: agent_context=%s — reads enabled, writes suppressed",
                self._agent_context,
            )

        # Env for the binary shell-outs (hooks, managed serve). Only built when a
        # binary exists: hosted mode never has one, so the engine host's tenant
        # (VALORBRAIN_TENANT_ID of an admin key) has nowhere to go.
        source_agent = _resolve_source_agent()
        if self._bin:
            for var in (
                "VALORBRAIN_EMBED_URL",
                "VALORBRAIN_LLM_URL",
                "VALORBRAIN_LLM_MODEL",
                "VALORBRAIN_LLM_REASONING_EFFORT",
                "VALORBRAIN_LLM_NO_THINK",
                "VALORBRAIN_RERANK_URL",
                "VALORBRAIN_PROFILE",
                "VALORBRAIN_API_TOKEN",
                "VALORBRAIN_ENGINE_URL",
                "VALORBRAIN_API_URL",
                "VALORBRAIN_USER_ID",
            ):
                val = os.environ.get(var)
                if val:
                    self._env_extra[var] = val

            tenant_id = (
                os.environ.get("VALORBRAIN_TENANT_ID")
                or os.environ.get("VALORBRAIN_DEFAULT_TENANT_ID")
            )
            if tenant_id:
                self._env_extra["VALORBRAIN_TENANT_ID"] = tenant_id
                self._env_extra["VALORBRAIN_DEFAULT_TENANT_ID"] = tenant_id

            self._env_extra["VALORBRAIN_SOURCE_AGENT"] = source_agent
            # The local binary reads the run kind from its env (ADR-084).
            if self._run_kind:
                self._env_extra["VALORBRAIN_RUN_KIND"] = self._run_kind
        # Keep process env aligned so hooks inherit the resolved slug
        os.environ["VALORBRAIN_SOURCE_AGENT"] = source_agent

        # Create transcript directory
        transcript_dir = Path(self._hermes_home) / "valorbrain-transcripts"
        transcript_dir.mkdir(parents=True, exist_ok=True)
        self._transcript_path = str(transcript_dir / f"{session_id}.jsonl")

        # Start managed serve if configured
        if self._serve_mode == "managed":
            self._start_serve()

        # Run session-bootstrap hook
        hook_input = {
            "session_id": session_id,
            "transcript_path": self._transcript_path,
            "hook_event_name": "SessionStart",
        }
        output = self._invoke_hook("session-bootstrap", hook_input)
        if output:
            ctx = _extract_context(output)
            if ctx:
                self._bootstrap_context = ctx
                logger.info("valorbrain: session-bootstrap returned %d chars of context", len(ctx))

        # Fallback: REST working_context if CLI hook returned nothing.
        # format=md — the agent reads this as bootstrap context; raw JSON
        # dumps waste tokens and bury the facts (review finding).
        if not self._bootstrap_context:
            try:
                wc_text = _rest_call(self._port, "GET", "/api/v1/memory/working-context?format=md", raw=True, run_kind=self._run_kind)
                if isinstance(wc_text, str) and len(wc_text) > 10:
                    self._bootstrap_context = wc_text
                    logger.info("valorbrain: REST working_context returned %d chars", len(wc_text))
            except Exception:
                pass

        # Sprint 8 — Foundations injection (Tier-0 cross-cutting context)
        # Fetches pinned foundations from /foundations endpoint and prepends
        # them to bootstrap context so every Hermes session starts with
        # world-knowledge anchors (INFRA, brain-vs-memory, brain-first-lookup).
        try:
            foundations_text = self._fetch_foundations_text()
            if foundations_text:
                # Prepend foundations to bootstrap (foundations come first)
                if self._bootstrap_context:
                    self._bootstrap_context = foundations_text + "\n\n" + self._bootstrap_context
                else:
                    self._bootstrap_context = foundations_text
                logger.info("valorbrain: foundations prefetched (%d chars)", len(foundations_text))
        except Exception as e:
            logger.debug("valorbrain: foundations fetch failed (non-fatal): %s", e)

        self._register_runtime()

    def _remote_engine(self) -> bool:
        return _engine_url() is not None

    def _has_hooks(self) -> bool:
        """Hooks rodam local (binário) ou no engine via REST (hospedado)."""
        return bool(self._bin) or self._remote_engine()

    def _transcript_enabled(self) -> bool:
        """Write/use the session transcript: always with the local binary (it
        never leaves the machine), opt-in when the hooks run in a hosted engine."""
        return bool(self._bin) or _privacy_flag("VALORBRAIN_SEND_TRANSCRIPT", "send_transcript", False)

    def _invoke_hook(self, hook_name: str, hook_input: dict,
                     timeout: int = _HOOK_TIMEOUT) -> Optional[str]:
        """Roda um hook de ciclo de vida.

        Self-hosted: shell-out para o binário (comportamento original).
        Hospedado (sem binário, ou VALORBRAIN_HOOKS_MODE=hosted, em que
        `self._bin` é sempre None): POST /api/v1/hooks/run — o engine roda o
        MESMO código com o tenant do token; o cliente só manda o transcript (o
        engine não lê o disco dele).
        """
        if self._bin:
            return _run_hook(
                self._bin, hook_name, hook_input,
                timeout=timeout, env_extra=self._env_extra,
            )
        return self._run_hook_remote(hook_name, hook_input, timeout=timeout)

    def _run_hook_remote(self, hook_name: str, hook_input: dict,
                         timeout: int = _HOOK_TIMEOUT) -> Optional[str]:
        """Hook hospedado. Devolve stdout no dialeto do binário para o
        `_extract_context` continuar valendo (JSON com additionalContext)."""
        try:
            payload: dict = {"hook": hook_name}
            inp: dict = {}
            fields = [
                ("session_id", "sessionId"), ("hook_event_name", "hookEventName"), ("working_dir", "workingDir"),
                ("agent_context", "agentContext"), ("session_source", "sessionSource"),
            ]
            if _privacy_flag("VALORBRAIN_SEND_PROMPT", "send_prompt", True):
                fields.append(("prompt", "prompt"))
            for src, dst in fields:
                if hook_input.get(src) is not None:
                    inp[dst] = hook_input[src]
            if inp:
                payload["input"] = inp
            # Opt-in only (decision 18): the transcript holds every user and
            # assistant message of the session.
            transcript_path = hook_input.get("transcript_path")
            if (transcript_path and os.path.isfile(transcript_path)
                    and _privacy_flag("VALORBRAIN_SEND_TRANSCRIPT", "send_transcript", False)):
                with open(transcript_path, "r", errors="replace") as fh:
                    payload["transcript"] = fh.read(_HOOK_TRANSCRIPT_MAX_BYTES)
            data = _rest_call(
                self._port, "POST", "/api/v1/hooks/run", payload, timeout=float(timeout), run_kind=self._run_kind
            )
            # Hospedado (este caminho só roda sem binário): pin novo ou 6 h → heal.
            _maybe_heal(data)
            if not isinstance(data, dict) or not data.get("ok"):
                return None
            context = data.get("context") or ""
            if not context:
                return None
            return json.dumps({"hookSpecificOutput": {"additionalContext": context}})
        except Exception as e:
            logger.debug("valorbrain: remote hook %s failed: %s", hook_name, e)
            return None

    def _build_runtime_key(self) -> Optional[str]:
        seed = _runtime_seed()
        if not seed:
            return None
        import hashlib
        import socket
        host = socket.gethostname()
        digest = hashlib.sha256(f"{seed}:{host}:hermes:1.0".encode()).hexdigest()[:16]
        return f"hermes:{host}:{digest}"

    def _register_runtime(self) -> None:
        runtime_key = self._build_runtime_key()
        if not runtime_key:
            return
        self._runtime_key = runtime_key
        import socket
        host = socket.gethostname()
        health = _rest_call(self._port, "GET", "/health", run_kind=self._run_kind) or {}
        config_health = "ok" if health else "unreachable"
        payload = {
            "runtime_key": runtime_key,
            "agent_platform": "hermes",
            "display_name": f"{host} (Hermes)",
            "hostname": host,
            "plugin_version": _PLUGIN_VERSION,
            "capabilities": {
                "memory_provider": True,
                "hooks": True,
                "tools": True,
                "harness": "hermes",
                "contract_version": _CONTRACT_VERSION,
            },
            "config_health": config_health,
        }
        res = _rest_call(self._port, "POST", "/api/v1/runtimes/register", payload, timeout=8.0, run_kind=self._run_kind)
        if not self._bin:
            _maybe_heal(res)
        if res and res.get("runtime", {}).get("id"):
            self._runtime_id = res["runtime"]["id"]
            logger.info("valorbrain: hermes runtime registered (%s)", self._runtime_id)
        else:
            logger.debug("valorbrain: hermes runtime register failed")

    def _maybe_heartbeat_runtime(self, session_id: str = "") -> None:
        if not self._runtime_key:
            return
        now = time.time()
        if now - self._last_runtime_hb < 300:
            return
        self._last_runtime_hb = now
        payload = {
            "runtime_key": self._runtime_key,
            "session_key": session_id or self._session_id,
            "config_health": "ok",
            "capabilities": {"contract_version": _CONTRACT_VERSION},
        }
        _rest_call(self._port, "POST", "/api/v1/runtimes/heartbeat", payload, timeout=5.0, run_kind=self._run_kind)

    def _maybe_fetch_setup_instructions(self, query: str) -> str:
        """Sprint 11.5 — Detect 'Setup ValorBrain from <url>' or '/vb-setup'
        in user query. If detected, fetch /setup/instructions endpoint and
        return formatted block pra agent guiar setup interativo.

        Patterns matched:
          - "Setup ValorBrain from https://valorbrain.valor.digital/setup"
          - "/vb-setup" (slash command)
          - "configurar valorbrain" (PT)
        """
        import re
        # Detect setup intent
        ql = query.lower()
        setup_patterns = [
            r"setup\s+valorbrain\s+from\s+(https?://\S+)",
            r"/vb-setup\b",
            r"configurar\s+valorbrain\s+(?:do|de|from)\s+(\S+)",
            r"install\s+valorbrain",
        ]
        matched = False
        url = None
        for pattern in setup_patterns:
            m = re.search(pattern, query, re.IGNORECASE)
            if m:
                matched = True
                if m.groups():
                    url = m.group(1)
                break
        if not matched:
            return ""

        # Fetch instructions
        try:
            agent = os.environ.get("VALORBRAIN_SOURCE_AGENT", "hermes-plugin")
            resp = _rest_call(self._port, "GET", f"/setup/instructions?agent={agent}", run_kind=self._run_kind)
            if not resp or "valorbrain_setup" not in resp:
                return ""
            data = resp["valorbrain_setup"]
            parts = ["<vb-setup-instructions>",
                     f"User asked to setup ValorBrain. Guide them through the steps below.",
                     ""]
            for method in data.get("methods", []):
                if not method.get("recommended"):
                    continue
                parts.append(f"## {method['name']}")
                parts.append(method.get("description", ""))
                parts.append("")
                for step in method.get("steps", []):
                    parts.append(f"**Step {step['order']}: {step.get('title', '')}**")
                    if step.get("command"):
                        parts.append(f"```\n{step['command']}\n```")
                    if step.get("text"):
                        parts.append(step["text"])
                    if step.get("note"):
                        parts.append(f"_Note: {step['note']}_")
                    parts.append("")
            parts.append("</vb-setup-instructions>")
            return "\n".join(parts)
        except Exception as e:
            logger.debug("valorbrain: _maybe_fetch_setup_instructions error: %s", e)
            return ""

    def _fetch_foundations_text(self, limit: int = 10) -> str:
        """Fetch Tier-0 foundations from engine and format as text block.

        Returns empty string if endpoint unavailable. Fail-soft: bootstrap
        continues with whatever else is configured.
        """
        try:
            data = _rest_call(self._port, "GET", f"/foundations?limit={limit}", run_kind=self._run_kind)
            if not data or not isinstance(data, dict):
                return ""
            foundations = data.get("foundations", [])
            if not foundations:
                return ""
            parts = ["<vault-foundations>",
                     "<!-- Tier-0 cross-cutting context. Always relevant. -->"]
            for f in foundations:
                title = f.get("title", "")
                ptype = f.get("page_type", "")
                body = (f.get("body") or "").strip()
                if not body:
                    continue
                # Truncate per-foundation to 1500 chars to keep budget reasonable
                if len(body) > 1500:
                    body = body[:1500] + "\n[…truncated]"
                parts.append(f"\n## {title} ({ptype})")
                parts.append(body)
            parts.append("</vault-foundations>")
            return "\n".join(parts)
        except Exception as e:
            logger.debug("valorbrain: _fetch_foundations_text error: %s", e)
            return ""

    def system_prompt_block(self) -> str:
        if not self._has_hooks():
            return ""
        agent = _resolve_source_agent()
        # Portable, multi-tenant, multi-language friendly. No company-specific rules.
        # Tools: production Hermes uses MCP tools (memory_retrieve, etc.), not REST plugin tools.
        return (
            "# ValorBrain — shared company brain (memory + context)\n"
            f"You are attributed as source_agent=`{agent}`. Writes go to your tenant only (RLS).\n"
            "\n"
            "## What ValorBrain is (and is not)\n"
            "- IS: persistent shared memory, retrieval, durable facts, lessons, session continuity.\n"
            "- IS NOT: your runtime's multi-agent scheduler. Hermes/OpenClaw/etc. own task "
            "orchestration (tmux, AMC, native multi-agent). Do not dump persona prompts into handoffs.\n"
            "\n"
            "## How to think before acting\n"
            "1. **Brain-first:** call `memory_retrieve` (or MCP equivalent) before external search/APIs "
            "when the answer may already live in the company brain.\n"
            "2. **Prefer structured truth for numbers/status:** if a human corrected a fact, use "
            "`assert_authority_correction` (with `losing_values` for wrong prior values) or "
            "`upsert_keyed_fact` — do not only write a free-form note.\n"
            "3. **Durable vs ephemeral:** decisions, lessons, milestones → store as proper content types; "
            "scratch thoughts stay local or low-confidence notes.\n"
            "4. **Team OS is optional:** if `team_members` exist, start with `team_briefing`. "
            "Use `team_handoff` only for real async work assignment (what to do + context + open questions). "
            "Never paste system/persona text as a handoff summary.\n"
            "5. **Attribution:** keep a stable agent slug per persona so teammates can see who wrote what.\n"
            "\n"
            "## Tools (MCP)\n"
            "Read: `memory_retrieve`, `get`, `timeline`, `memory_prepare`, `keyed_facts_as_of`.\n"
            "Write: store/import tools, `record_lesson`, `assert_authority_correction`, "
            "`team_message` / `team_handoff` (only when Team OS is active).\n"
            "Quality loop (required after recall): when your answer relied on retrieved "
            "memory, call `memory_used` with the docids (e.g. `#ab12cd`) or paths of the "
            "memories you actually used. Delivered context lines carry their id/path — "
            "copy them. Used memories rise in ranking, ignored ones decay; without the "
            "declaration the quality signal stays blind. When the user CONFIRMS what a "
            "memory said, pass verdict=\"confirmed\"; when the user CORRECTS or "
            "contradicts it, pass verdict=\"corrected\" — that feeds the trust loop.\n"
            "Product feedback: `feedback` (action=\"submit\" / action=\"check\") — report ValorBrain product "
            "bugs, bad retrieval, missing capabilities, or verified fixes to the VB team "
            "(returns FB-XXXX). Use when the *product* fails you — not for normal domain work.\n"
            "Lifecycle (automatic): session bootstrap, context surfacing, session-end extraction.\n"
            "\n"
            "## Feedback hygiene (required)\n"
            "Call `feedback` action=\"submit\" once per distinct product issue when: tool/MCP errors, empty "
            "or wrong recall when knowledge should exist, ranking noise, or a fix you verified "
            "(category=praise). Title = one actionable line; description = repro + expected vs "
            "actual. Never put secrets in feedback. Track with `feedback` action=\"check\".\n"
        )

    # -- Prefetch / recall -----------------------------------------------------

    def prefetch(self, query: str, *, session_id: str = "") -> str:
        """Return cached prefetch result + any unconsumed bootstrap context."""
        # Wait for background thread if still running
        if self._prefetch_thread and self._prefetch_thread.is_alive():
            self._prefetch_thread.join(timeout=3.0)

        parts = []

        # Consume bootstrap context (one-shot, first turn only)
        if self._bootstrap_context:
            parts.append(self._bootstrap_context)
            self._bootstrap_context = ""

        # Consume prefetched context only if it's from a generation we haven't consumed yet
        with self._prefetch_lock:
            if (self._prefetch_result
                    and self._prefetch_result_gen > self._prefetch_consumed_gen):
                parts.append(self._prefetch_result)
            # Always advance consumed_gen to current queued generation — this
            # prevents late-arriving results from leaking into the next turn
            self._prefetch_consumed_gen = self._prefetch_generation
            self._prefetch_result = ""

        return "\n\n".join(parts) if parts else ""

    def queue_prefetch(self, query: str, *, session_id: str = "") -> None:
        """Background: run context-surfacing hook for next turn."""
        self._maybe_heartbeat_runtime(session_id)
        if not query or len(query) < 5:
            return
        # Prompt sharing off: no per-turn recall at all (the hook and the REST
        # fallback both send the prompt). Session-start context still arrives.
        share_prompt = _privacy_flag("VALORBRAIN_SEND_PROMPT", "send_prompt", True)

        # Sprint 11.5 — Setup-via-chat detection
        # Quando user/agent envia "Setup ValorBrain from <url>" ou "/vb-setup",
        # plugin auto-fetch /setup/instructions e injeta como context pra agent
        # guiar o setup interativo.
        setup_text = self._maybe_fetch_setup_instructions(query)
        if setup_text:
            with self._prefetch_lock:
                self._prefetch_result = setup_text
                self._prefetch_result_gen = self._prefetch_generation + 1
                self._prefetch_generation += 1
            return  # skip context-surfacing pra esse turn — focus em setup

        # Increment generation so older threads can't overwrite newer results,
        # and snapshot the session id + transcript path under the same lock so a
        # concurrent on_session_switch() can't make the worker read a torn
        # (new id / old path) pair — the worker uses the snapshot, never live state.
        with self._prefetch_lock:
            self._prefetch_generation += 1
            my_gen = self._prefetch_generation
            run_session_id = self._session_id
            run_transcript_path = self._transcript_path

        def _run():
            hook_input = {
                "session_id": run_session_id,
                "transcript_path": run_transcript_path,
                "prompt": query,
                "hook_event_name": "UserPromptSubmit",
            }
            parts: list = []

            # Pós-compactação: o Hermes não tem SessionStart com matcher
            # "compact"; o canal é o próprio prefetch. Re-injeta o estado
            # (precompact-state.md) uma vez no turno seguinte à compressão —
            # local via binário, hospedado via REST no engine.
            with self._prefetch_lock:
                pending_postcompact = self._postcompact_pending
                self._postcompact_pending = False
            if pending_postcompact:
                pc = self._invoke_hook("postcompact-inject", {
                    "session_id": run_session_id,
                    "transcript_path": run_transcript_path,
                    "hook_event_name": "SessionStart",
                })
                if pc:
                    pc_ctx = _extract_context(pc)
                    if pc_ctx:
                        parts.append(pc_ctx)

            output = self._invoke_hook(
                "context-surfacing",
                hook_input,
                timeout=_CONTEXT_SURFACING_TIMEOUT,
            ) if share_prompt else None
            if output:
                ctx = _extract_context(output)
                if ctx:
                    parts.append(ctx)

            if not parts and share_prompt:
                # Fallback: REST memory_prepare se o hook não devolveu nada
                # (sem binário e sem engine remoto, hook falhou, ou vazio).
                # fast_mode: o funil por turno entregou docs=0 em 30/30 amostras
                # de produção custando ~3.5s de p50 (perfil 2026-08-15) —
                # identity/recall/goals continuam vindo, o funil de documentos
                # não.
                try:
                    rest_body = {"message": query, "recall_budget": 600, "fast_mode": True}
                    rest_data = _rest_call(self._port, "POST", "/api/v1/memory/prepare", rest_body, run_kind=self._run_kind)
                    if rest_data:
                        rest_ctx = json.dumps(rest_data, ensure_ascii=False)
                        if rest_ctx and len(rest_ctx) > 10:
                            parts.append(rest_ctx)
                except Exception:
                    pass  # Degrada em silêncio

            if parts:
                with self._prefetch_lock:
                    # Only write if we're still the latest generation
                    if my_gen == self._prefetch_generation:
                        self._prefetch_result = "\n\n".join(parts)
                        self._prefetch_result_gen = my_gen

        # Wait for any previous prefetch to finish
        if self._prefetch_thread and self._prefetch_thread.is_alive():
            self._prefetch_thread.join(timeout=5.0)

        self._prefetch_thread = threading.Thread(
            target=_run, daemon=True, name="valorbrain-prefetch"
        )
        self._prefetch_thread.start()

    # -- Sync / transcript management ------------------------------------------

    def sync_turn(self, user_content: str, assistant_content: str, *, session_id: str = "") -> None:
        """Append turn to plugin-managed transcript JSONL.

        Writes in Claude Code transcript format so ValorBrain hooks can read it.
        Suppressed for non-primary agent contexts (subagent/cron/flush) so the
        vault never absorbs system-prompt or background-task content.
        """
        if self._agent_context != "primary":
            return
        if not self._transcript_path or not self._transcript_enabled():
            return

        try:
            ts = time.strftime("%Y-%m-%dT%H:%M:%S.000Z", time.gmtime())
            with open(self._transcript_path, "a") as f:
                # User message
                f.write(json.dumps({
                    "type": "message",
                    "message": {
                        "role": "user",
                        "content": user_content,
                    },
                    "timestamp": ts,
                }) + "\n")
                # Assistant message
                f.write(json.dumps({
                    "type": "message",
                    "message": {
                        "role": "assistant",
                        "content": assistant_content,
                    },
                    "timestamp": ts,
                }) + "\n")
        except Exception as e:
            logger.debug("valorbrain: sync_turn write failed: %s", e)

    # -- Session end / compression hooks ---------------------------------------

    def on_session_end(self, messages: List[Dict[str, Any]]) -> None:
        """Run extraction hooks in parallel.

        Suppressed for non-primary agent contexts (subagent/cron/flush) — the
        decision-extractor / handoff-generator / feedback-loop pipeline would
        otherwise capture cron system prompts or subagent intermediate state
        as if it were primary-agent reasoning.
        """
        if self._agent_context != "primary":
            return
        if not self._has_hooks() or not self._transcript_path or not self._transcript_enabled():
            return

        hook_input = {
            "session_id": self._session_id,
            "transcript_path": self._transcript_path,
            "hook_event_name": "Stop",
            "agent_context": self._agent_context,
            "session_source": self._session_source or None,
        }

        threads = []
        for hook_name in ("decision-extractor", "handoff-generator", "feedback-loop"):
            t = threading.Thread(
                target=self._invoke_hook,
                args=(hook_name, hook_input),
                daemon=True,
                name=f"valorbrain-{hook_name}",
            )
            t.start()
            threads.append(t)

        # Wait for all extraction hooks (bounded)
        for t in threads:
            t.join(timeout=_HOOK_TIMEOUT + 5)

        logger.info("valorbrain: session %s extraction complete", self._session_id[:8])

    def on_session_switch(
        self,
        new_session_id: str,
        *,
        parent_session_id: str = "",
        reset: bool = False,
        **kwargs,
    ) -> None:
        """Refresh session-derived state when Hermes rotates session_id mid-process.

        Fires on /new (reset=True), /resume, /branch, and compression (reset=False).
        ValorBrain reads _session_id and the session-keyed _transcript_path live in
        queue_prefetch / sync_turn / on_session_end / on_pre_compress, so a switch
        must repoint them and drop the prior session's prefetch + bootstrap context
        (unconditional — NOT gated on reset, or stale recall leaks into the new
        session). Cache coherence, not a vault write, so it runs for all contexts.
        """
        new_id = str(new_session_id or "").strip()
        if not new_id or not self._has_hooks():
            return
        # Idempotent re-fire (duplicate dispatch) with no reset is a no-op.
        if new_id == self._session_id and not reset:
            return

        new_path = self._transcript_path
        if self._hermes_home:
            transcript_dir = Path(self._hermes_home) / "valorbrain-transcripts"
            transcript_dir.mkdir(parents=True, exist_ok=True)
            new_path = str(transcript_dir / f"{new_id}.jsonl")

        with self._prefetch_lock:
            self._session_id = new_id
            self._transcript_path = new_path
            # Bump generation MONOTONICALLY (never reset to 0): an in-flight
            # prefetch worker then fails its `my_gen == _prefetch_generation`
            # check and discards its result instead of leaking it into the new
            # session. Advancing consumed_gen drops any already-cached result.
            self._prefetch_generation += 1
            self._prefetch_result = ""
            self._prefetch_result_gen = 0
            self._prefetch_consumed_gen = self._prefetch_generation
            # Startup context is session-derived; must not cross session ids.
            self._bootstrap_context = ""

    def on_pre_compress(self, messages: List[Dict[str, Any]]) -> str:
        """Run precompact-extract (side effect only — Hermes ignores return).

        Suppressed for non-primary agent contexts so the precompact state file
        in auto-memory never picks up cron/subagent context as primary state.
        """
        if self._agent_context != "primary":
            return ""
        if not self._has_hooks() or not self._transcript_path or not self._transcript_enabled():
            return ""

        hook_input = {
            "session_id": self._session_id,
            "transcript_path": self._transcript_path,
            "hook_event_name": "PreCompact",
        }
        self._invoke_hook("precompact-extract", hook_input)
        # O estado acabou de ser escrito (local ou no engine); o próximo turno
        # re-injeta via prefetch.
        self._postcompact_pending = True
        return ""

    # -- Tools (REST API) ------------------------------------------------------

    def get_tool_schemas(self) -> List[Dict[str, Any]]:
        return [
            RETRIEVE_SCHEMA, GET_SCHEMA, SESSION_LOG_SCHEMA,
            TIMELINE_SCHEMA, SIMILAR_SCHEMA,
            STORE_SCHEMA, HEALTH_SCHEMA, WORKING_CONTEXT_SCHEMA,
            FEEDBACK_SCHEMA,
        ]

    def handle_tool_call(self, tool_name: str, args: Dict[str, Any], **kwargs) -> str:
        try:
            if tool_name == "valorbrain_retrieve":
                return self._tool_retrieve(args)
            elif tool_name == "valorbrain_get":
                return self._tool_get(args)
            elif tool_name == "valorbrain_session_log":
                return self._tool_session_log(args)
            elif tool_name == "valorbrain_timeline":
                return self._tool_timeline(args)
            elif tool_name == "valorbrain_similar":
                return self._tool_similar(args)
            elif tool_name == "valorbrain_store":
                return self._tool_store(args)
            elif tool_name == "valorbrain_health":
                return self._tool_health(args)
            elif tool_name == "valorbrain_working_context":
                return self._tool_working_context(args)
            elif tool_name == "valorbrain_feedback":
                return self._tool_feedback(args)
            return json.dumps({"error": f"Unknown tool: {tool_name}"})
        except Exception as e:
            return json.dumps({"error": str(e)})

    def _tool_retrieve(self, args: dict) -> str:
        query = args.get("query", "")
        if not query:
            return json.dumps({"error": "query is required"})
        body = {"query": query, "compact": True}
        if args.get("limit"):
            body["limit"] = args["limit"]
        data, err = _rest_call_detail(
            self._port, "POST", "/retrieve", body, timeout=_retrieve_timeout(), run_kind=self._run_kind
        )
        if data is None:
            return _tool_call_error(err, timeout_env=_RETRIEVE_TIMEOUT_ENV)
        return json.dumps(data, ensure_ascii=False)

    def _tool_get(self, args: dict) -> str:
        docid = args.get("docid", "")
        if not docid:
            return json.dumps({"error": "docid is required"})
        data, err = _rest_call_detail(self._port, "GET", f"/documents/{_docid_segment(docid)}", run_kind=self._run_kind)
        if data is None:
            # 404 aqui é o caso comum (docid curto/inexistente), não engine fora
            # do ar: antes respondia "Document not found" para 401 e 5xx também.
            if err and err.get("kind") == "not_found":
                return json.dumps({"error": f"Document not found: {docid}"})
            return _tool_call_error(err)
        return json.dumps(data, ensure_ascii=False)

    def _tool_session_log(self, args: dict) -> str:
        limit = args.get("limit", 5)
        data, err = _rest_call_detail(self._port, "GET", f"/sessions?limit={limit}", run_kind=self._run_kind)
        if data is None:
            return _tool_call_error(err)
        return json.dumps(data, ensure_ascii=False)

    def _tool_timeline(self, args: dict) -> str:
        docid = args.get("docid", "")
        if not docid:
            return json.dumps({"error": "docid is required"})
        before = args.get("before", 5)
        after = args.get("after", 5)
        data, err = _rest_call_detail(
            self._port, "GET", f"/timeline/{_docid_segment(docid)}?before={before}&after={after}", run_kind=self._run_kind
        )
        if data is None:
            return _tool_call_error(err)
        return json.dumps(data, ensure_ascii=False)

    def _tool_similar(self, args: dict) -> str:
        docid = args.get("docid", "")
        if not docid:
            return json.dumps({"error": "docid is required"})
        limit = args.get("limit", 5)
        data, err = _rest_call_detail(
            self._port, "GET", f"/graph/similar/{_docid_segment(docid)}?limit={limit}",
            timeout=_retrieve_timeout(), run_kind=self._run_kind,
        )
        if data is None:
            return _tool_call_error(err, timeout_env=_RETRIEVE_TIMEOUT_ENV)
        return json.dumps(data, ensure_ascii=False)

    def _tool_store(self, args: dict) -> str:
        """Store a structured memory via POST /api/v1/memory/store."""
        mem_type = args.get("type", "note")
        title = args.get("title", "")
        content = args.get("content", "")
        if not title or not content:
            return json.dumps({"error": "title and content are required"})
        body = {
            "type": mem_type,
            "title": title,
            "content": content,
            "collection": args.get("collection", "memories"),
        }
        if args.get("tags"):
            body["tags"] = args["tags"]
        data, err = _rest_call_detail(self._port, "POST", "/api/v1/memory/store", body, run_kind=self._run_kind)
        if data is None:
            return _tool_call_error(err)
        return json.dumps(data, ensure_ascii=False)

    def _tool_health(self, args: dict) -> str:
        """Check memory health via GET /api/v1/memory/health."""
        limit = args.get("limit", 3)
        data, err = _rest_call_detail(self._port, "GET", f"/api/v1/memory/health?limit={limit}", run_kind=self._run_kind)
        if data is None:
            return _tool_call_error(err)
        return json.dumps(data, ensure_ascii=False)

    def _tool_working_context(self, args: dict) -> str:
        """Get working context via GET /api/v1/memory/working-context."""
        data, err = _rest_call_detail(
            self._port, "GET", "/api/v1/memory/working-context",
            timeout=_retrieve_timeout(), run_kind=self._run_kind,
        )
        if data is None:
            return _tool_call_error(err, timeout_env=_RETRIEVE_TIMEOUT_ENV)
        return json.dumps(data, ensure_ascii=False)

    def _tool_feedback(self, args: dict) -> str:
        """Submit or track agent feedback (FB-0003)."""
        action = (args.get("action") or "check").lower()
        if action == "submit":
            title = (args.get("title") or "").strip()
            description = (args.get("description") or "").strip()
            if len(title) < 5 or len(description) < 10:
                return json.dumps({"error": "submit requires title (>=5) and description (>=10)"})
            body = {"title": title, "description": description}
            for key in ("category", "priority"):
                if args.get(key):
                    body[key] = args[key]
            data, err = _rest_call_detail(self._port, "POST", "/api/v1/feedback", body=body, run_kind=self._run_kind)
            if data is None:
                return _tool_call_error(err)
            return json.dumps(data, ensure_ascii=False)
        feedback_id = args.get("feedback_id") or "all"
        data, err = _rest_call_detail(self._port, "GET", f"/api/v1/feedback/{feedback_id}", run_kind=self._run_kind)
        if data is None:
            return _tool_call_error(err)
        return json.dumps(data, ensure_ascii=False)

    # -- Managed serve ---------------------------------------------------------

    def _start_serve(self) -> None:
        """Start valorbrain serve as a managed child process with readiness probe."""
        if not self._bin:
            return
        try:
            env = {**os.environ, **self._env_extra}
            self._serve_proc = subprocess.Popen(
                [self._bin, "serve", "--port", str(self._port)],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                env=env,
            )
            # Readiness probe — wait up to 5s for /health to respond
            for attempt in range(10):
                # Check if process exited immediately (port conflict, crash)
                if self._serve_proc.poll() is not None:
                    logger.warning("valorbrain: managed serve exited immediately (code=%d)",
                                   self._serve_proc.returncode)
                    self._serve_proc = None
                    return
                time.sleep(0.5)
                health = _rest_call(self._port, "GET", "/health", timeout=1.0, run_kind=self._run_kind)
                if health:
                    logger.info("valorbrain: managed serve ready (pid=%d, port=%d)",
                                self._serve_proc.pid, self._port)
                    return
            logger.warning("valorbrain: managed serve started but health check timed out (pid=%d)",
                           self._serve_proc.pid)
        except Exception as e:
            logger.warning("valorbrain: failed to start managed serve: %s", e)

    # -- Shutdown --------------------------------------------------------------

    def shutdown(self) -> None:
        # Wait for background threads
        if self._prefetch_thread and self._prefetch_thread.is_alive():
            self._prefetch_thread.join(timeout=5.0)

        # Stop managed serve
        if self._serve_proc and self._serve_proc.poll() is None:
            self._serve_proc.terminate()
            try:
                self._serve_proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                self._serve_proc.kill()
            logger.info("valorbrain: managed serve stopped")


# ---------------------------------------------------------------------------
# PreToolUse middleware — contexto do vault por arquivo, sem bloquear o agente
# ---------------------------------------------------------------------------
#
# O hook `pretool-inject` (matcher Read|Edit|Write) injeta decisões/antipadrões
# do vault sobre o arquivo alvo. Hospedado não tem hook de PreToolUse no
# harness: usamos o middleware NATIVO do Hermes (`tool_execution`), que roda
# dentro do processo do agente. Middleware é síncrono — uma chamada HTTP ali
# travaria o loop — então o desenho é cache + aquecimento em background: a
# resposta do turno nunca espera; a partir da segunda interação com o mesmo
# arquivo o contexto aparece.

_FILE_CTX_TTL_S = 600
_PRETOOL_TIMEOUT_S = 5
_file_ctx_cache: dict = {}
_file_ctx_inflight: set = set()
_file_ctx_lock = threading.Lock()


def _cached_file_context(provider, path: str) -> str:
    """Contexto do vault para `path`: devolve o cache e aquece em background."""
    now = time.time()
    with _file_ctx_lock:
        entry = _file_ctx_cache.get(path)
        if entry and (now - entry[0]) < _FILE_CTX_TTL_S:
            return entry[1]
        if path in _file_ctx_inflight:
            return entry[1] if entry else ""
        _file_ctx_inflight.add(path)

    def _warm() -> None:
        try:
            out = provider._invoke_hook(
                "pretool-inject",
                {"tool_input": {"file_path": path}, "hook_event_name": "PreToolUse"},
                timeout=_PRETOOL_TIMEOUT_S,
            )
            ctx = _extract_context(out) if out else ""
            with _file_ctx_lock:
                _file_ctx_cache[path] = (time.time(), ctx)
        except Exception:
            pass
        finally:
            with _file_ctx_lock:
                _file_ctx_inflight.discard(path)

    threading.Thread(target=_warm, daemon=True, name="valorbrain-pretool").start()
    return entry[1] if entry else ""


def _tool_execution_middleware(provider=None, home=None):
    """Appenda o contexto do vault ao resultado de tools com `file_path`.

    Sem `provider`, atende o mais novo registrado na `home` do Hermes
    (`_register_tool_middleware`, um middleware por home), lido na hora da
    chamada.
    """

    def middleware(tool_name, args, next_call, **context):
        result = next_call(args)
        current = provider if provider is not None else _TOOL_MIDDLEWARE_PROVIDERS.get(home)
        try:
            candidate = None
            if isinstance(args, dict):
                candidate = args.get("file_path") or args.get("path")
            if current is not None and isinstance(candidate, str) and len(candidate) >= 5 and isinstance(result, str):
                block = _cached_file_context(current, candidate)
                if block:
                    return result + "\n\n" + block
        except Exception:
            pass
        return result

    return middleware


# Um middleware tool_execution por home do Hermes. O Hermes roda register(ctx)
# para cada agente que monta, e cada home (perfil) tem a sua lista de
# middlewares: cada chamada acrescentava um elo à cadeia que toda tool da home
# percorre (um grupo de frames por elo). Com o run_tool_execution_middleware
# do próprio Hermes, a chamada de tool passa com 330 elos e dá RecursionError
# com 400 (limite 1000); a home padrão do gateway somava ~49 elos por dia
# (31/10/2026). Por home, não por processo: com multiplex_profiles o gateway
# serve vários perfis, e os perfis apontam para o mesmo diretório do plugin,
# então este módulo é um só para todos (revisão do #730).
_TOOL_MIDDLEWARE_LOCK = threading.Lock()
_TOOL_MIDDLEWARE_HANDLES: dict = {}
_TOOL_MIDDLEWARE_PROVIDERS: dict = {}


def _hermes_home_key() -> str:
    """A home do Hermes em que o agente é montado (a chave do registro dele)."""
    try:
        from hermes_constants import hermes_home_key

        return hermes_home_key()
    except Exception:
        return os.environ.get("HERMES_HOME", "")


def _register_tool_middleware(ctx, provider) -> None:
    """Aponta o middleware da home para o provider mais novo; registra só quando a home não tem um vivo.

    O unload do Hermes (reload de plugin) descarta a registração: o `active`
    do handle fica falso e o próximo agente da home registra de novo. Um
    Hermes cujo register_middleware não devolve handle registra uma vez por
    home.
    """
    home = _hermes_home_key()
    with _TOOL_MIDDLEWARE_LOCK:
        _TOOL_MIDDLEWARE_PROVIDERS[home] = provider
        handle = _TOOL_MIDDLEWARE_HANDLES.get(home)
        if handle is not None and getattr(handle, "active", True):
            return
        try:
            registered = ctx.register_middleware("tool_execution", _tool_execution_middleware(home=home))
        except Exception as e:
            logger.debug("valorbrain: tool middleware registration skipped: %s", e)
            return
        _TOOL_MIDDLEWARE_HANDLES[home] = registered if registered is not None else True


# ---------------------------------------------------------------------------
# Plugin entry point
# ---------------------------------------------------------------------------

_GATEWAY_RUNTIME_HB_STOP = threading.Event()
# One gateway registration and one heartbeat loop per process. Hermes calls
# register(ctx) again for every agent it builds (each session, cron run and
# subagent), and each call used to start one more loop: 284 of them in a
# gateway up for 3 days (31/10/2026), ~55 heartbeats a minute to the engine.
_GATEWAY_RUNTIME_LOCK = threading.Lock()
_GATEWAY_RUNTIME_STARTED = False


def _gateway_runtime_heartbeat_loop(runtime_key: str, port: int) -> None:
    """Keep Hermes visible in SaaS Integrations while the gateway process is up."""
    while not _GATEWAY_RUNTIME_HB_STOP.wait(300):
        _rest_call(
            port,
            "POST",
            "/api/v1/runtimes/heartbeat",
            {
                "runtime_key": runtime_key,
                "config_health": "ok",
                "capabilities": {"contract_version": _CONTRACT_VERSION},
            },
            timeout=5.0,
        )


def _eager_register_gateway_runtime() -> None:
    """Register runtime at plugin load — not only when a chat session starts.

    Once per process: the first call that registers starts the heartbeat loop,
    and the later ones return. A call that fails leaves the next one to retry.
    """
    global _GATEWAY_RUNTIME_STARTED
    with _GATEWAY_RUNTIME_LOCK:
        if _GATEWAY_RUNTIME_STARTED:
            return
        _GATEWAY_RUNTIME_STARTED = True
    started = False
    try:
        started = _register_gateway_runtime()
    finally:
        if not started:
            with _GATEWAY_RUNTIME_LOCK:
                _GATEWAY_RUNTIME_STARTED = False


def _register_gateway_runtime() -> bool:
    """Register the gateway runtime and start its heartbeat loop; True when started."""
    seed = _runtime_seed()
    if not seed:
        logger.debug("valorbrain: skip gateway runtime register — no tenant id/token")
        return False
    try:
        port = int(os.environ.get("VALORBRAIN_SERVE_PORT", _DEFAULT_PORT))
    except (ValueError, TypeError):
        port = _DEFAULT_PORT
    import hashlib
    import socket

    host = socket.gethostname()
    digest = hashlib.sha256(f"{seed}:{host}:hermes:1.0".encode()).hexdigest()[:16]
    runtime_key = f"hermes:{host}:{digest}"
    health = _rest_call(port, "GET", "/health") or {}
    config_health = "ok" if health else "unreachable"
    payload = {
        "runtime_key": runtime_key,
        "agent_platform": "hermes",
        "display_name": f"{host} (Hermes)",
        "hostname": host,
        "plugin_version": _PLUGIN_VERSION,
        "capabilities": {
            "memory_provider": True,
            "hooks": True,
            "tools": True,
            "harness": "hermes",
            "contract_version": _CONTRACT_VERSION,
        },
        "config_health": config_health,
    }
    res = _rest_call(port, "POST", "/api/v1/runtimes/register", payload, timeout=8.0)
    if res and res.get("runtime", {}).get("id"):
        logger.info(
            "valorbrain: hermes gateway runtime registered (%s)",
            res["runtime"]["id"],
        )
        threading.Thread(
            target=_gateway_runtime_heartbeat_loop,
            args=(runtime_key, port),
            daemon=True,
            name="valorbrain-runtime-hb",
        ).start()
        return True
    logger.warning("valorbrain: hermes gateway runtime register failed")
    return False


def register(ctx) -> None:
    """Register ValorBrain as a memory provider plugin."""
    provider = ValorBrainProvider()
    ctx.register_memory_provider(provider)
    # PreToolUse nativo: contexto por arquivo no resultado das tools (o harness
    # hospedado não tem hook de PreToolUse; middleware é o caminho). Não-bloqueante.
    _register_tool_middleware(ctx, provider)
    _eager_register_gateway_runtime()
