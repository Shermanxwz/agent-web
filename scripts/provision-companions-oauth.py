#!/usr/bin/env python3
"""Provision the unified 'companions' OAuth scope, verifier client, and trusted hosts in Keycloak."""
from __future__ import annotations

import argparse
import json
import os
import subprocess
from pathlib import Path
from urllib.parse import urlencode, urlsplit
from urllib.request import Request, urlopen

BASE = "http://127.0.0.1:18080/memorybridge-auth"
ROOT = "/admin/realms/memorybridge"
SCOPE = "companions"
CLIENT = "companions-mcp-resource-server"
TRUSTED_HOSTS = (
    "chatgpt.com",
    "chat.openai.com",
    "muse.ai",
    "agent.meta.ai",
    "meta.ai",
    "platform.muse.ai",
)


def container_env(name: str) -> dict[str, str]:
    doc = json.loads(subprocess.check_output(["docker", "inspect", name]))[0]
    return dict(item.split("=", 1) for item in doc["Config"]["Env"] if "=" in item)


def request(path: str, token: str | None = None, data: object = None, method: str | None = None):
    headers = {"Accept": "application/json"}
    if token:
        headers["Authorization"] = "Bearer " + token
    body = None
    if data is not None:
        headers["Content-Type"] = "application/json"
        body = json.dumps(data).encode("utf-8")
    with urlopen(Request(BASE + path, data=body, headers=headers, method=method), timeout=20) as response:
        raw = response.read(1024 * 1024)
        return json.loads(raw) if raw else None


def admin_token() -> str:
    env = container_env("memorybridge-chatgpt-auth")
    body = urlencode({
        "client_id": "admin-cli",
        "grant_type": "password",
        "username": env["KC_BOOTSTRAP_ADMIN_USERNAME"],
        "password": env["KC_BOOTSTRAP_ADMIN_PASSWORD"],
    }).encode("utf-8")
    with urlopen(Request(BASE + "/realms/master/protocol/openid-connect/token", data=body), timeout=20) as resp:
        return json.load(resp)["access_token"]


def provision(public_url: str, output: Path) -> None:
    parsed = urlsplit(public_url)
    if parsed.scheme != "https" or not parsed.hostname or parsed.path != "/companions/mcp":
        raise ValueError("public_url must be https://<domain>/companions/mcp")
    metadata_url = f"https://{parsed.hostname}/.well-known/oauth-protected-resource/companions/mcp"

    mb_env = container_env("memorybridge-chatgpt")
    owners = [p.strip() for p in mb_env["MEMORYBRIDGE_OAUTH_ALLOWED_SUBJECTS"].split(",") if p.strip()]
    if not owners:
        raise ValueError("owner allowlist is empty")

    token = admin_token()
    scopes = request(ROOT + "/client-scopes", token)
    clients = request(ROOT + "/clients", token)
    policies = request(
        ROOT + "/components?type=org.keycloak.services.clientregistration.policy.ClientRegistrationPolicy",
        token,
    )

    comp_scope = next((s for s in scopes if s["name"] == SCOPE), None)
    if comp_scope is None:
        request(ROOT + "/client-scopes", token, {
            "name": SCOPE,
            "description": "Unified Bidirectional MCP Tools & Events for Codex Web Companions (OpenAI Dots + Meta Muse)",
            "protocol": "openid-connect",
            "attributes": {
                "include.in.token.scope": "true",
                "display.on.consent.screen": "true",
                "consent.screen.text": "Connect OpenAI Dots & Meta Muse with Codex Web Companions MCP",
            },
        }, "POST")
        comp_scope = next(s for s in request(ROOT + "/client-scopes", token) if s["name"] == SCOPE)

    scope_id = comp_scope["id"]
    mappers = request(ROOT + "/client-scopes/" + scope_id + "/protocol-mappers/models", token)
    for name, audience in (("companions-mcp-resource", public_url), ("companions-mcp-introspection", CLIENT)):
        if any(m["name"] == name for m in mappers):
            continue
        request(ROOT + "/client-scopes/" + scope_id + "/protocol-mappers/models", token, {
            "name": name,
            "protocol": "openid-connect",
            "protocolMapper": "oidc-audience-mapper",
            "consentRequired": False,
            "config": {
                "id.token.claim": "false",
                "access.token.claim": "true",
                "introspection.token.claim": "true",
                "included.custom.audience": audience,
            },
        }, "POST")

    optional = request(ROOT + "/default-optional-client-scopes", token)
    if not any(s["id"] == scope_id for s in optional):
        request(ROOT + "/default-optional-client-scopes/" + scope_id, token, method="PUT")

    for client in clients:
        if (
            client.get("standardFlowEnabled") or client["clientId"] == "cweb-chatgpt-direct-upstreams"
        ) and client["clientId"] not in (
            "account", "account-console", "security-admin-console", "admin-cli", "realm-management", "broker"
        ):
            if SCOPE not in client.get("optionalClientScopes", []):
                request(ROOT + "/clients/" + client["id"] + "/optional-client-scopes/" + scope_id, token, method="PUT")

    added_hosts: list[str] = []
    for policy in policies:
        if policy["providerId"] == "allowed-client-templates":
            allowed = policy.setdefault("config", {}).setdefault("allowed-client-scopes", [])
            if SCOPE not in allowed:
                allowed.append(SCOPE)
                request(ROOT + "/components/" + policy["id"], token, policy, "PUT")
        elif policy["providerId"] == "trusted-hosts":
            hosts = policy.setdefault("config", {}).setdefault("trusted-hosts", [])
            changed = False
            for h in TRUSTED_HOSTS:
                if h not in hosts:
                    hosts.append(h)
                    added_hosts.append(h)
                    changed = True
            if changed:
                request(ROOT + "/components/" + policy["id"], token, policy, "PUT")

    resource = next((c for c in clients if c["clientId"] == CLIENT), None)
    if resource is None:
        request(ROOT + "/clients", token, {
            "clientId": CLIENT,
            "name": "Codex Web Companions MCP token verifier",
            "protocol": "openid-connect",
            "publicClient": False,
            "standardFlowEnabled": False,
            "directAccessGrantsEnabled": False,
            "serviceAccountsEnabled": False,
            "fullScopeAllowed": False,
            "defaultClientScopes": [],
            "optionalClientScopes": [],
        }, "POST")
        resource = next(c for c in request(ROOT + "/clients", token) if c["clientId"] == CLIENT)

    secret = request(ROOT + "/clients/" + resource["id"] + "/client-secret", token)["value"]
    output.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    cfg = {
        "public_url": public_url,
        "metadata_url": metadata_url,
        "issuer": mb_env["MEMORYBRIDGE_AUTH_ISSUER"],
        "introspection_endpoint": BASE + "/realms/memorybridge/protocol/openid-connect/token/introspect",
        "introspection_client_id": CLIENT,
        "introspection_client_secret": secret,
        "allowed_subjects": owners,
        "required_scope": SCOPE,
    }
    output.write_text(json.dumps(cfg, indent=2) + "\n", encoding="utf-8")
    os.chmod(output, 0o600)
    print(json.dumps({
        "ready": True,
        "scope": SCOPE,
        "client": CLIENT,
        "public_url": public_url,
        "added_trusted_hosts": added_hosts,
    }))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--public-url", required=True, help="Public MCP URL (https://<domain>/companions/mcp)")
    parser.add_argument("--output", type=Path, default=Path("/etc/codex-web-companions/oauth.json"))
    args = parser.parse_args()
    provision(args.public_url, args.output)
