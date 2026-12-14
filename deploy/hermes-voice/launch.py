"""Start Hermes Agent's gateway with a narrowed API server for gille-voice (INFER-613).

Run as ``<venv>/bin/python -I launch.py`` by hermes-voice.service. Upstream's API server serves far
more than chat: /v1/runs (whose body may carry a client-chosen room execution policy that replaces
the configured toolsets, unauthenticated by any secret), /api/jobs (unattended cron agents),
artifacts, browser control, sessions and platform ingress, and every request may pick another
provider or model. This launcher, pinned to the reviewed upstream commit in install.sh:

- registers only the routes in ALLOWED (anything else is a 404, including /p/<profile>/ ingress);
- ignores per-request provider/model/model_options, so every turn runs on the configured model;
- skips the main $HERMES_HOME/.env load (the unit also mounts an empty read-only file there);
- admits a request proxied by `tailscale serve` (the phone page, INFER-617) only when tailscaled
  identifies its sender as the owner. tailscaled always sets X-Forwarded-Proto on proxied requests
  and strips and re-sets the Tailscale-User-* headers, so a tailnet device cannot pose as the owner
  and cannot make a proxied request look direct; direct requests are limited by the unit's network
  allow-list instead;
- adds a deny-all Content-Security-Policy to every response, since API responses share the page's
  origin.

It fails closed: if upstream internals no longer match, it exits before serving.
"""

import os
import sys

ALLOWED = {
    ("GET", "/health"),
    ("GET", "/v1/health"),
    ("GET", "/v1/models"),
    ("GET", "/v1/toolsets"),
    ("POST", "/v1/chat/completions"),
}


def _fail(msg: str) -> None:
    print(f"hermes-voice launch: {msg}; refusing to start", file=sys.stderr, flush=True)
    sys.exit(78)  # EX_CONFIG


def main() -> None:
    from hermes_cli import env_loader
    if not callable(getattr(env_loader, "load_hermes_dotenv", None)):
        _fail("hermes_cli.env_loader.load_hermes_dotenv not found")
    env_loader.load_hermes_dotenv = lambda *a, **k: []

    from aiohttp import web
    import gateway.platforms.api_server as api

    adapter = getattr(api, "APIServerAdapter", None)
    original_table = getattr(adapter, "_http_route_table", None)
    if adapter is None or not callable(original_table) or not hasattr(adapter, "_handle_profile_ingress") \
            or not callable(getattr(api, "_request_agent_overrides", None)):
        _fail("API server internals differ from the reviewed commit")

    def narrowed_table(self):
        rows = [r for r in original_table(self) if (r[0], r[1]) in ALLOWED]
        if {(r[0], r[1]) for r in rows} != ALLOWED:
            _fail("an allowed route is missing upstream")
        return rows

    async def not_found(self, request):
        raise web.HTTPNotFound()

    adapter._http_route_table = narrowed_table
    adapter._handle_profile_ingress = not_found
    api._request_agent_overrides = lambda body, **kwargs: {}

    owner = os.environ.get("HERMES_VOICE_OWNER_LOGIN", "")
    original_cors = getattr(api, "cors_middleware", None)
    headers = getattr(api, "_SECURITY_HEADERS", None)
    if not owner or "@" not in owner:
        _fail("HERMES_VOICE_OWNER_LOGIN is not set")
    if original_cors is None or not isinstance(headers, dict):
        _fail("API server middleware differs from the reviewed commit")
    headers["Content-Security-Policy"] = "default-src 'none'; frame-ancestors 'none'; base-uri 'none'"

    @web.middleware
    async def owner_only_proxy(request, handler):
        proxied = any(k.lower() == "x-forwarded-proto" for k in request.headers.keys())
        if proxied and request.headers.getall("Tailscale-User-Login", []) != [owner]:
            raise web.HTTPForbidden()
        return await original_cors(request, handler)

    api.cors_middleware = owner_only_proxy

    sys.argv = ["hermes", "gateway", "run"]
    from hermes_cli.main import main as hermes_main
    sys.exit(hermes_main())


if __name__ == "__main__":
    main()
