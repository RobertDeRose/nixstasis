#!/usr/bin/env python3
"""Exercise the production/laptop claim boundary with Caddy and real signed JWTs."""

import argparse
import base64
import hashlib
import hmac
import http.client
import json
import os
from pathlib import Path
import queue
import socket
import subprocess
import tempfile
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

ROOT = Path(__file__).resolve().parents[3]
JWT_KEY = "proxy-test-jwt-signing-secret-0123456789abcdef"
PROXY_TOKEN = "proxy-test-proxy-secret-0123456789abcdef"
DEVICE_ID = "11111111-1111-4111-8111-111111111111"
# A custom name shows that no route depends on the default "nixstasis" host.
APP_HOST = "fleet.proxy.test"
ENV = {
    "BASE_DOMAIN": "proxy.test",
    "PHX_HOST": APP_HOST,
    "NIXSTASIS_BRAND_NAME": "Acme Fleet",
    "PORT": "4000",
    "ACME_EMAIL": "proxy@example.test",
    "CLIENT_ID": "00000000-0000-0000-0000-000000000001",
    "CLIENT_SECRET": "proxy-test-client-secret",
    "TENANT_ID": "00000000-0000-0000-0000-000000000002",
    "JWT_KEY": JWT_KEY,
    "NIXSTASIS_PROXY_AUTH_TOKEN": PROXY_TOKEN,
    "AUTHORIZED_ROLES": "nixstasis/viewer nixstasis/operator nixstasis/admin",
    "AUTHORIZED_GROUPS": "viewer operator admin",
    "NIXSTASIS_VIEWER_GROUPS": "viewer",
    "NIXSTASIS_OPERATOR_GROUPS": "operator",
    "NIXSTASIS_ADMIN_GROUPS": "admin",
    "FRPS_HTTP_PORT": "8080",
    "FRPS_DASHBOARD_PORT": "7500",
}
FORGED_HEADERS = {
    "X-Token-Subject": "attacker",
    "X-Token-User-Name": "Attacker",
    "X-Token-User-Email": "attacker@example.test",
    "X-Token-User-Roles": "nixstasis/admin",
    "X-Token-Device-Id": "22222222-2222-4222-8222-222222222222",
    "X-Token-Device-Ids": "33333333-3333-4333-8333-333333333333",
    "X-Token-Allowed-Device-Ids": "44444444-4444-4444-8444-444444444444",
    "X-Token-Future-Claim": "untrusted",
    "X-Nixstasis-Proxy-Token": "attacker-proxy-token",
}
# Cockpit sends both: a frame rule that blocks the operator UI, and a policy that must survive the proxy.
DEVICE_POLICY = "default-src 'self'"
DEVICE_HEADERS = {"X-Frame-Options": "sameorigin", "Content-Security-Policy": DEVICE_POLICY}


class EchoHandler(BaseHTTPRequestHandler):
    """Expose the headers, path, and body that actually reach the test upstream."""

    def do_GET(self):
        """Echo a GET or POST as JSON so tests can inspect Caddy's forwarding.

        Record each arrival so rejection tests can prove that Caddy never sent
        the request upstream. The do_POST alias uses this same handler; no
        application authentication runs here because this tests the proxy boundary.
        """
        headers = {k.lower(): v for k, v in self.headers.items()}
        self.server.requests.put((self.command, self.path, headers))
        body = self.rfile.read(int(self.headers.get("Content-Length", "0")))
        payload = json.dumps({
            "headers": headers,
            "path": self.path,
            "body": body.decode(),
        }).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(payload)))
        for name, value in DEVICE_HEADERS.items():
            self.send_header(name, value)
        self.end_headers()
        self.wfile.write(payload)

    do_POST = do_GET

    def log_message(self, *_args):
        """Suppress default HTTP access logs to keep assertion failures readable."""
        pass


def signed_token(scoped, role="nixstasis/viewer"):
    """Create a five-minute HS512 JWT with the single given role.

    The identity claims always name the fixed trusted-viewer test user; only the
    roles claim varies. When scoped, include a fixed device_ids claim to prove the
    deployment never forwards it as device scope; otherwise omit it. The token is
    signed with the isolated test key, not a production key.
    """
    def encode(value):
        """Return the unpadded base64url bytes required by JWT segments."""
        return base64.urlsafe_b64encode(value).rstrip(b"=")

    now = int(time.time())
    claims = {
        "sub": "trusted-viewer",
        "name": "Trusted Viewer",
        "email": "viewer@example.test",
        "roles": [role],
        "iat": now,
        "exp": now + 300,
    }
    if scoped:
        claims["device_ids"] = [DEVICE_ID]
    message = b".".join(encode(json.dumps(value).encode()) for value in [
        {"alg": "HS512", "typ": "JWT"}, claims,
    ])
    signature = hmac.new(JWT_KEY.encode(), message, hashlib.sha512).digest()
    return (message + b"." + encode(signature)).decode()


def local_config(caddy, filename, backend_port, listen_port):
    """Adapt a deployment Caddyfile into a loopback-only integration-test config.

    Preserve host order and authorization policies while replacing upstreams.

    Args:
        caddy: Path to the Caddy executable.
        filename: Deployment Caddyfile to adapt.
        backend_port: Port of the local echo server.
        listen_port: Port for the test proxy.

    Returns:
        Adapted configuration as a JSON-compatible dictionary.

    Raises:
        subprocess.CalledProcessError: Caddy rejects the configuration.
        AssertionError: The expected set of host routes is missing.
    """
    adapted = subprocess.run(
        [caddy, "adapt", "--adapter", "caddyfile", "--config", str(filename)],
        env={**os.environ, **ENV}, capture_output=True, text=True, check=True,
    )
    config = json.loads(adapted.stdout)
    # Named hosts must still match before the wildcard.
    routes = [route for server in config["apps"]["http"]["servers"].values()
              for route in server["routes"]
              if any(host in match.get("host", [])
                     for match in route.get("match", [])
                     for host in [APP_HOST, "frp-admin.proxy.test",
                                  "*.proxy.test"])]
    if len(routes) != 3:
        raise AssertionError(
            "Expected exactly one Nixstasis, FRPS dashboard, and wildcard host route")
    config["admin"] = {"disabled": True}
    config["apps"].pop("tls", None)
    config["apps"]["http"]["servers"] = {"test": {
        "listen": [f"127.0.0.1:{listen_port}"],
        "automatic_https": {"disable": True},
        "routes": routes,
    }}
    policies = config["apps"]["security"]["config"]["authorization_policies"]
    config["apps"]["security"]["config"] = {"authorization_policies": policies}

    def redirect_upstreams(value):
        """Recursively point every reverse proxy at the local echo backend.

        Mutate only upstream addresses, leaving handler order and policy intact.
        """
        if isinstance(value, dict):
            if value.get("handler") == "reverse_proxy":
                value["upstreams"] = [{"dial": f"127.0.0.1:{backend_port}"}]
            for child in value.values():
                redirect_upstreams(child)
        elif isinstance(value, list):
            for child in value:
                redirect_upstreams(child)

    redirect_upstreams(routes)
    return config


def drain_requests(backend):
    """Remove and return the upstream arrivals recorded since the previous drain.

    Each arrival is a (method, path, lowercase headers) tuple in arrival order.
    """
    arrivals = []
    while not backend.requests.empty():
        arrivals.append(backend.requests.get())
    return arrivals


class ProxyClaimsTest(unittest.TestCase):
    """Verify deployed claim sanitization with real Caddy and signed role JWTs."""

    caddy = "caddy"

    def check_config(self, name):
        """Check one Caddyfile with and without a device_ids token claim.

        Start an isolated echo backend and stop its serving thread even if a
        proxy assertion fails. Each scope mode is reported as a separate subtest.
        """
        with ThreadingHTTPServer(("127.0.0.1", 0), EchoHandler) as backend:
            backend.requests = queue.SimpleQueue()
            thread = threading.Thread(target=backend.serve_forever, daemon=True)
            thread.start()
            try:
                for scoped in [False, True]:
                    with self.subTest(config=name, scoped=scoped):
                        self.check_proxy(name, backend, scoped)
            finally:
                backend.shutdown()
                thread.join()

    def check_proxy(self, name, backend, scoped):
        """Run one adapted Caddy instance and exercise every proxy boundary check.

        Cover application claims, the device tunnel access check, the admin-only
        FRPS dashboard, and rejected Connection nominations. Use temporary
        config/data directories and a free local port. Fail with captured logs if
        startup exits or times out, and always reap the process.
        """
        with socket.socket() as listener:
            listener.bind(("127.0.0.1", 0))
            port = listener.getsockname()[1]
        config = local_config(self.caddy, ROOT / "deploy/compose/caddy" / name,
                              backend.server_port, port)
        with tempfile.TemporaryDirectory(prefix="nixstasis-proxy-claims-") as tmp:
            config_path = Path(tmp) / "caddy.json"
            config_path.write_text(json.dumps(config))
            with (Path(tmp) / "caddy.log").open("w+") as log:
                process = subprocess.Popen(
                    [self.caddy, "run", "--config", str(config_path)],
                    env={**os.environ, "XDG_DATA_HOME": tmp, "XDG_CONFIG_HOME": tmp},
                    stdout=log, stderr=log,
                )
                try:
                    deadline = time.monotonic() + 15
                    while True:
                        if process.poll() is not None or time.monotonic() > deadline:
                            log.seek(0)
                            self.fail(f"Caddy failed to start: {log.read()}")
                        try:
                            with socket.create_connection(("127.0.0.1", port), timeout=0.1):
                                break
                        except OSError:
                            time.sleep(0.05)
                    self.exercise_requests(port, scoped)
                    self.exercise_device_tunnel(port, backend, scoped)
                    self.exercise_frp_admin(port, backend)
                    self.exercise_rejected_connections(port, backend)
                finally:
                    process.terminate()
                    try:
                        process.wait(timeout=5)
                    except subprocess.TimeoutExpired:
                        process.kill()
                        process.wait()

    def request(self, *args, **kwargs):
        """Send a request as send does, and return only its status and body bytes."""
        response, body = self.send(*args, **kwargs)
        return response.status, body

    def send(self, port, method, path, authenticated=False, extra_headers=(),
             scoped=False, host=APP_HOST, role="nixstasis/viewer"):
        """Send a local proxy test request and close its connection.

        Args:
            port: Listening port of the local proxy.
            method: HTTP request method.
            path: Request path.
            authenticated: Include the test identity.
            extra_headers: Ordered name-value pairs, allowing duplicate names.
            scoped: Include the test device scope.
            host: Virtual host under test.
            role: Role assigned to the test identity.

        Returns:
            A pair containing the HTTP response and its body bytes.
        """
        headers = dict(FORGED_HEADERS)
        headers["Host"] = host
        if authenticated:
            headers["Authorization"] = f"Bearer {signed_token(scoped, role)}"
        connection = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
        try:
            # Emit separate fields so repeated Connection headers are tested too.
            body = b"runtime-body"
            connection.putrequest(method, path, skip_host=True)
            for name, value in [*headers.items(), *extra_headers]:
                connection.putheader(name, value)
            connection.putheader("Content-Length", str(len(body)))
            connection.endheaders(body)
            response = connection.getresponse()
            return response, response.read()
        finally:
            connection.close()

    def exercise_requests(self, port, scoped):
        """Assert that runtime routes strip claims and operator routes rebuild them.

        Runtime paths and bodies must survive proxying with only the proxy-owned
        credential. Operator routes must forward the signed viewer identity, never
        forward device scope even when the token carries it, and reject requests
        without a token.
        """
        for method, path in [
            ("POST", "/api/json/device_runtime/devices/register"),
            ("POST", "/api/json/device_runtime/devices/device-a/heartbeat?api_key=device-credential"),
            ("POST", "/api/json/device_runtime/devices/device-a/command_results?api_key=device-credential"),
            ("GET", "/api/json/device_runtime/devices/device-a/command_payloads/ref-a?api_key=device-credential"),
            ("POST", "/api/v1/devices/register"),
            ("POST", "/api/v1/devices/device-a/heartbeat?api_key=device-credential"),
            ("POST", "/api/v1/devices/device-a/command_results?api_key=device-credential"),
            ("GET", "/api/v1/devices/device-a/command_payloads/ref-a?api_key=device-credential"),
        ]:
            status, body = self.request(port, method, path)
            self.assertEqual(status, 200, body)
            result = json.loads(body)
            self.assertEqual(result["path"], path)
            self.assertEqual(result["body"], "runtime-body")
            self.assertEqual(result["headers"]["x-nixstasis-proxy-token"], PROXY_TOKEN)
            self.assertFalse(any(k.startswith("x-token-") for k in result["headers"]), result)

        for path in ["/reports", "/api/json/devices", "/api/json/device_runtime/devices"]:
            status, body = self.request(port, "GET", path, authenticated=True,
                                        scoped=scoped)
            self.assertEqual(status, 200, body)
            claims = {k: v for k, v in json.loads(body)["headers"].items()
                      if k.startswith("x-token-")}
            expected = {
                "x-token-subject": "trusted-viewer",
                "x-token-user-name": "Trusted Viewer",
                "x-token-user-email": "viewer@example.test",
                "x-token-user-roles": "nixstasis/viewer",
            }
            self.assertEqual(claims, expected)
            self.assertEqual(json.loads(body)["headers"]["x-nixstasis-proxy-token"], PROXY_TOKEN)
            status, _body = self.request(port, "GET", path)
            self.assertIn(status, [302, 303, 401, 403])

        status, body = self.request(port, "GET", "/live/websocket", authenticated=True,
                                    extra_headers=[("Connection", "keep-alive, Upgrade"),
                                                   ("Upgrade", "websocket")],
                                    scoped=scoped)
        self.assertEqual(status, 200, body)
        headers = json.loads(body)["headers"]
        self.assertEqual(headers["connection"].lower(), "upgrade")
        self.assertEqual(headers["upgrade"], "websocket")
        self.assertNotIn("x-token-device-ids", headers)
        self.assertEqual(headers["x-token-user-roles"], "nixstasis/viewer")
        self.assertEqual(headers["x-nixstasis-proxy-token"], PROXY_TOKEN)

    def exercise_device_tunnel(self, port, backend, scoped):
        """Assert that device tunnel hosts authorize before asking Phoenix.

        The Phoenix access check must be called once with only AuthCrunch-verified
        claims, never forged client claims or device scope, plus the proxy-owned
        token and the requested tunnel host. Anonymous requests must be rejected
        before either the access check or FRPS is reached. Only the device host and
        the operator UI may show the page in a frame, and the device's own policy
        must still apply.
        """
        tunnel_host = f"atom-{DEVICE_ID.replace('-', '')}.proxy.test"

        drain_requests(backend)
        response, body = self.send(port, "GET", "/", authenticated=True, scoped=scoped,
                                   host=tunnel_host)
        self.assertEqual(response.status, 200, body)
        self.assertIsNone(response.getheader("X-Frame-Options"))
        self.assertCountEqual(response.headers.get_all("Content-Security-Policy"),
                              [DEVICE_POLICY, f"frame-ancestors 'self' https://{APP_HOST}"])
        checks = [headers for _method, path, headers in drain_requests(backend)
                  if path == "/internal/frp/access"]
        self.assertEqual(len(checks), 1, "Phoenix access check was not called once")
        check = checks[0]
        claims = {k: v for k, v in check.items() if k.startswith("x-token-")}
        self.assertEqual(claims, {
            "x-token-subject": "trusted-viewer",
            "x-token-user-name": "Trusted Viewer",
            "x-token-user-email": "viewer@example.test",
            "x-token-user-roles": "nixstasis/viewer",
        })
        self.assertEqual(check["x-nixstasis-proxy-token"], PROXY_TOKEN)
        self.assertEqual(check["x-nixstasis-requested-host"], tunnel_host)

        status, _body = self.request(port, "GET", "/", host=tunnel_host)
        self.assertIn(status, [302, 303, 401, 403])
        self.assertEqual(drain_requests(backend), [],
                         "Anonymous tunnel request reached an upstream")

    def exercise_frp_admin(self, port, backend):
        """Assert that only admin tokens reach the FRPS dashboard upstream.

        The admin request must be served by the dashboard host itself, not the
        wildcard device route and its Phoenix access check. Viewer, operator, and
        anonymous requests, including forged admin role headers, must be rejected
        before FRPS is reached.
        """
        host = "frp-admin.proxy.test"
        drain_requests(backend)
        status, body = self.request(port, "GET", "/", authenticated=True,
                                    role="nixstasis/admin", host=host)
        self.assertEqual(status, 200, body)
        self.assertEqual([path for _method, path, _headers in drain_requests(backend)],
                         ["/"])

        for role in ["nixstasis/viewer", "nixstasis/operator"]:
            status, _body = self.request(port, "GET", "/", authenticated=True,
                                         role=role, host=host)
            self.assertIn(status, [302, 303, 401, 403], role)
        status, _body = self.request(port, "GET", "/", host=host)
        self.assertIn(status, [302, 303, 401, 403])
        self.assertEqual(drain_requests(backend), [],
                         "Non-admin dashboard request reached FRPS")

    def exercise_rejected_connections(self, port, backend):
        """Assert that trusted-header Connection nominations never reach the backend.

        Cover authenticated and anonymous operator/runtime requests, mixed case,
        comma-separated values, and repeated fields in either order. Each request
        must return 400 without increasing the upstream arrival count.
        """
        for header in FORGED_HEADERS:
            for values in [
                [header],
                [f"keep-alive, \t{header.swapcase()}\t, Upgrade"],
                ["keep-alive", header],
                [header, "keep-alive"],
            ]:
                for authenticated in [False, True]:
                    for method, path in [("GET", "/api/json/devices"),
                                         ("POST", "/api/v1/devices/register")]:
                        with self.subTest(connection=values, authenticated=authenticated, path=path):
                            before = backend.requests.qsize()
                            status, body = self.request(
                                port, method, path, authenticated=authenticated,
                                extra_headers=[("Connection", value) for value in values],
                            )
                            self.assertEqual(status, 400, body)
                            self.assertEqual(backend.requests.qsize(), before,
                                             "Rejected request reached the upstream")

    def test_production(self):
        """Verify the production Caddyfile's scoped and unrestricted claim boundary."""
        self.check_config("Caddyfile")

    def test_laptop(self):
        """Verify the laptop Caddyfile uses the same trusted-claim boundary."""
        self.check_config("Caddyfile.laptop")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--caddy", default=os.environ.get("CADDY_BIN", "caddy"),
                        help="Caddy binary built with the pinned security plugin")
    args = parser.parse_args()
    ProxyClaimsTest.caddy = args.caddy
    unittest.main(argv=[__file__], verbosity=2)
