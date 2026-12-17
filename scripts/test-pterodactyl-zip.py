#!/usr/bin/env python3
"""Smoke-test the actual deployment archive over an existing installation."""
import hashlib
import http.cookiejar
from http.server import BaseHTTPRequestHandler, HTTPServer
import json
import os
from pathlib import Path
import re
import socket
import subprocess
import tempfile
import threading
import time
import urllib.error
import urllib.request
import zipfile

root = Path(__file__).resolve().parent.parent
# Verify an alternate build without replacing the checked-in rollback archive.
_bundle_override = os.environ.get('ELFURA_PTERODACTYL_ZIP_PATH')
bundle = Path(_bundle_override).expanduser() if _bundle_override else root / 'elfura-pterodactyl.zip'
if not bundle.is_absolute():
    bundle = root / bundle
with tempfile.TemporaryDirectory(prefix='elfura-deploy-test-') as tmp:
    target = Path(tmp)
    (target / 'dist/backend').mkdir(parents=True)
    stale = target / 'dist/backend/index.js'
    stale.write_text('// stale backend without dashboard\n')
    old_time = time.time() - 600
    os.utime(stale, (old_time, old_time))
    (target / '.env').write_text('ELFURA_SECRET=test-deploy-password\nALLOWED_ORIGINS=*\n')
    (target / 'data').mkdir()
    persisted = '{"events":[],"bans":["https://example.org"]}'
    (target / 'data/roxy.json').write_text(persisted)
    with zipfile.ZipFile(bundle) as archive:
        archive_names = set(archive.namelist())
        assert '.env' not in archive_names
        assert 'deploy/STREAMING.env' not in archive_names and 'deploy/RESOLVER.env' not in archive_names, 'deployment secrets/templates must not be copied into the public ZIP'
        assert not any(name.startswith('data/') for name in archive_names)
    subprocess.run(['unzip', '-o', '-u', '-q', str(bundle), '-d', tmp], check=True)
    with zipfile.ZipFile(bundle) as archive:
        assert hashlib.sha256(stale.read_bytes()).digest() == hashlib.sha256(archive.read('dist/backend/index.js')).digest(), 'old backend was not overwritten'
    assert (target / '.env').read_text() == 'ELFURA_SECRET=test-deploy-password\nALLOWED_ORIGINS=*\n'
    assert (target / 'data/roxy.json').read_text() == persisted
    tls_probe = subprocess.run(
        ['node', '--input-type=module', '-e', 'const client = await import("wreq-js"); if (typeof client.fetch !== "function") throw new Error("fetch export missing");'],
        cwd=tmp, check=False, capture_output=True, text=True, timeout=30,
    )
    assert tls_probe.returncode == 0, f'Source 5 TLS runtime failed to load from the extracted ZIP: {tls_probe.stderr[-1000:]}'
    with socket.socket() as sock:
        sock.bind(('127.0.0.1', 0)); port = sock.getsockname()[1]
    # The ZIP must carry Source 5's pinned TLS client and Linux x64 native
    # bindings so AnimeSalt works without relying on an egg's npm-install step.
    with zipfile.ZipFile(bundle) as archive:
        names = set(archive.namelist())
        build_info = json.loads(archive.read('build-info.json'))
        stamped_source = build_info.get('commit', '').removesuffix('-dirty')
        source_commit = subprocess.check_output(['git', 'rev-parse', '--short', 'HEAD'], cwd=root, text=True).strip()
        parent_commit = subprocess.run(
            ['git', 'rev-parse', '--short', 'HEAD^'], cwd=root, text=True,
            check=False, capture_output=True,
        ).stdout.strip()
        changed_paths = subprocess.check_output(
            ['git', 'diff-tree', '--no-commit-id', '--name-only', '-r', 'HEAD'],
            cwd=root,
            text=True,
        ).splitlines()
        # A generated archive may be committed separately after its build; only
        # then is the immediate parent an acceptable source revision.
        zip_only_commit = bool(changed_paths) and set(changed_paths) == {bundle.name}
        assert (
            stamped_source == source_commit
            or (zip_only_commit and stamped_source == parent_commit)
        ), 'bundle build stamp must identify this source revision, not a stale archive'
        cluster_launcher = archive.read('cluster.js').decode('utf-8')
        assert 'falling back to in-process source resolution' in cluster_launcher, 'the optional same-host child must retain its permitted compatibility fallback'
        assert "ELFURA_RESOLVER_ALLOW_LOCAL === '0'" in cluster_launcher, 'the Pterodactyl cluster launcher must honor strict no-local mode'
        runtime_package = json.loads(archive.read('package.json'))
        assert 'cluster.js' in names, 'cluster launcher is required for the Pterodactyl main file'
        assert 'dist/backend/sources/dumb-broker.js' in names, 'the resolver-only Dumb Broker client must ship with the build'
        env_example = archive.read('.env.example').decode('utf-8')
        assert re.search(r'^# ELFURA_RESOLVER_ALLOW_LOCAL=0$', env_example, re.M), 'the deployment example must document fail-closed resolver mode'
        assert re.search(r'^# ELFURA_MULTIMOVIES_ENABLED=0$', env_example, re.M), 'Source 2 kill switch must be documented in the deployment example'
        assert 'passed the sampled live movie/TV identity' in env_example, 'deployment guidance must accurately record the measured Source 2 qualification'
        notice = archive.read('THIRD-PARTY-NOTICES.md').decode('utf-8')
        assert 'mayurgj/nama' in notice and '63298475847880dcc675b98e094212173c7b7a45' in notice, 'the NAMA attribution must ship with the provider code'
        assert 'not an open-source license' in notice.lower(), 'the permission must not be presented as an open-source license'
        assert 'ELFURA_RESOLVER_ALLOW_LOCAL=0' in archive.read('README.md').decode('utf-8'), 'Pterodactyl split instructions must disable local source scraping'
        assert 'BROKER_URL=https://middlegay.lovable.app' in env_example, 'the optional broker URL belongs in deployment guidance'
        assert re.search(r'^# FETCH_KEY=', env_example, re.M), 'the broker key must be documented as a server-side secret'
        assert not re.search(r'^(?!#)\s*FETCH_KEY\s*=\s*\S+', env_example, re.M), 'no broker key may be configured in the deployment archive'
        assert runtime_package.get('scripts', {}).get('start') == 'node cluster.js', 'npm start must use the cluster launcher'
        assert runtime_package.get('optionalDependencies', {}).get('wreq-js') == '3.2.0', 'other platforms may install the pinned Source 5 TLS transport'
        assert 'wreq-js' not in runtime_package.get('dependencies', {}), 'the TLS client must not be required for server boot'
        fast_relay_loader = 'node_modules/@elfura/fast-relay/index.js'
        fast_relay_manifest = 'node_modules/@elfura/fast-relay/package.json'
        assert fast_relay_loader in names and fast_relay_manifest in names, 'the optional @elfura/fast-relay loader must ship in the ZIP'
        wreq_module = 'node_modules/wreq-js/dist/wreq-js.js'
        wreq_license = 'node_modules/wreq-js/LICENSE'
        linux_gnu_manifest = 'node_modules/@wreq-js/binding-linux-x64-gnu/package.json'
        linux_gnu_binary = 'node_modules/@wreq-js/binding-linux-x64-gnu/wreq-js.linux-x64-gnu.node'
        assert wreq_module in names and wreq_license in names, 'the Source 5 TLS module and its license must ship in the ZIP'
        assert linux_gnu_manifest in names and linux_gnu_binary in names, 'Pterodactyl Linux x64 GNU must include the native TLS binding'
        assert archive.getinfo(linux_gnu_binary).file_size > 5_000_000, 'Source 5 native binding is missing or truncated'
        assert 'node_modules/@wreq-js/binding-linux-x64-musl/wreq-js.linux-x64-musl.node' in names, 'Alpine Pterodactyl should also have the musl TLS binding'
        for name in names:
            if name.endswith('/package.json'):
                manifest = json.loads(archive.read(name))
                assert not manifest.get('scripts'), f'{name} still declares lifecycle scripts: {manifest["scripts"]}'
        for prefix in (
            'node_modules/undici/', 'vendor/undici/',
            'node_modules/tweetnacl/', 'vendor/tweetnacl/',
            'cloudflare-worker/',
        ):
            assert not any(name.startswith(prefix) for name in names), f'obsolete runtime payload remains: {prefix}'
        for legacy in (
            'dist/backend/egress.js', 'dist/backend/dns-rescue.js',
            'dist/backend/proxy-pool.js', 'dist/backend/proxy-check.js',
            'dist/backend/relay-config.js',
        ):
            assert legacy not in names, f'obsolete runtime module remains: {legacy}'
        source_index = archive.read('dist/backend/sources/index.js').decode('utf-8')
        source_ids = re.findall(r"id: 'source-(\d+)'", source_index)
        assert source_ids == ['1', '2', '3', '4', '5', '6', '7', '8'], f'unexpected active source manifest: {source_ids}'
        assert 'dist/backend/sources/multimovies.js' in names and 'dist/backend/sources/multimovies-provider.js' in names, 'the production Source 2 adapter and provider must ship in the archive'
        assert 'dist/backend/sources/greybox.js' not in names, 'the retired historical Greybox implementation must not ship in the archive'
        assert 'ELFURA_GREYBOX' not in env_example, 'the retired Source 2 settings must not ship in the environment template'
        anime_salt_map = 'dist/backend/sources/animesalt-data/anilist-to-animesalt.json'
        anime_salt_license = 'dist/backend/sources/animesalt-data/LICENSE.txt'
        assert anime_salt_map in names, 'the compiled AniList-to-AnimeSalt identity map must ship in the runtime archive'
        assert anime_salt_license in names, 'the bundled identity map must retain its upstream MIT license notice'
        assert archive.getinfo(anime_salt_map).file_size > 50_000, 'the identity map archive entry is unexpectedly empty or truncated'
        license_text = archive.read(anime_salt_license).decode('utf-8')
        assert 'MIT License' in license_text and 'nyyrox2/Zenkai' in license_text, 'upstream identity-map attribution is missing'

    env = dict(os.environ, HOST='127.0.0.1', SERVER_PORT=str(port), ELFURA_CLUSTER_WORKERS='2')
    for flag in ('ELFURA_CITADEL_ENABLED', 'ELFURA_MULTIMOVIES_ENABLED', 'ELFURA_NXSHA_ENABLED', 'ELFURA_VIDLY_ENABLED', 'ELFURA_ANIMESALT_ENABLED'):
        env[flag] = '1'
    for flag in ('ELFURA_SECRET', 'ROXY_DATA_DIR', 'ELFURA_RESOLVER_URL', 'ELFURA_RESOLVER_TOKEN', 'ELFURA_RESOLVER_AUTOSTART', 'ELFURA_RESOLVER_PORT', 'ELFURA_CLUSTER_SHARED_RESOLVER'):
        env.pop(flag, None)
    process = subprocess.Popen(['node', 'cluster.js'], cwd=tmp, env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
    base = f'http://127.0.0.1:{port}'
    try:
        for _ in range(100):
            try:
                health = json.load(urllib.request.urlopen(base + '/api/v1/health', timeout=1))
                break
            except (OSError, urllib.error.URLError):
                if process.poll() is not None: raise RuntimeError('backend exited early')
                time.sleep(.1)
        else: raise RuntimeError('backend did not start')
        assert health['features']['roxy'] is True
        assert health['sourceCount'] == 8, f'expected eight configured sources, got {health.get("sourceCount")}'
        assert not re.search(r'source-\d+', json.dumps(health)), 'public health must not expose source IDs'
        assert not re.search(r'animesalt|ravok\.buzz|multimovies|nama', json.dumps(health), re.I), 'public health must not expose provider names or upstream hosts'
        resolver_probe = json.load(urllib.request.urlopen(base + '/api/v1/resolver-test'))
        assert resolver_probe['configured'] is False, 'single-server cluster must not configure a loopback resolver sidecar by default'
        assert resolver_probe['ok'] is True and resolver_probe['mode'] == 'local', 'the resolver probe must report healthy in-process resolution'
        page = urllib.request.urlopen(base + '/roxy')
        assert page.status == 200
        page_text = page.read().decode('utf-8')
        assert 'PRIVATE CONTROL ROOM' in page_text
        client = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()))
        req = urllib.request.Request(base + '/roxy/api/login', data=json.dumps({'password':'test-deploy-password'}).encode(), headers={'Origin':base,'Content-Type':'application/json'})
        assert client.open(req).status == 200
        overview = json.load(client.open(base + '/roxy/api/overview'))
        assert overview['bans'] == ['https://example.org']

        assert 'Outbound Proxy Pool' not in page_text and 'Egress relay' not in page_text

        def status(path):
            try:
                with client.open(base + path) as response:
                    return response.status
            except urllib.error.HTTPError as error:
                return error.code

        assert status('/roxy/api/proxies') == 404
        assert status('/roxy/api/relay') == 404
        assert status('/api/v1/egress') == 404
        assert status('/diagnose/egress') == 404

        print('✓ ZIP upgrade preserves operator data, bundles NAMA attribution and Source 2, starts the two-worker runtime, loads Source 5 TLS, and omits legacy egress/proxy payloads.')
    finally:
        process.terminate()
        try: process.wait(timeout=5)
        except subprocess.TimeoutExpired: process.kill(); process.wait()

    # A split streaming node must fail closed even when its resolver URL is
    # absent (for example, a Pterodactyl startup variable was not applied).
    with socket.socket() as sock:
        sock.bind(('127.0.0.1', 0)); strict_port = sock.getsockname()[1]
    strict_env = dict(os.environ, HOST='127.0.0.1', SERVER_PORT=str(strict_port), PORT=str(strict_port),
                      ELFURA_CLUSTER_WORKERS='1', ELFURA_SUPERVISE='0',
                      ELFURA_RESOLVER_ALLOW_LOCAL='0', REQUIRE_PLAYBACK_TOKEN='0')
    for flag in ('ELFURA_RESOLVER_URL', 'ELFURA_RESOLVER_BACKUP_URL', 'ELFURA_RESOLVER_THIRD_URL',
                 'ELFURA_RESOLVER_FOURTH_URL', 'ELFURA_CLUSTER_SHARED_RESOLVER', 'ELFURA_RESOLVER_AUTOSTART'):
        strict_env.pop(flag, None)
    for flag in ('ELFURA_CITADEL_ENABLED', 'ELFURA_MULTIMOVIES_ENABLED', 'ELFURA_NXSHA_ENABLED',
                 'ELFURA_VIDLY_ENABLED', 'ELFURA_ANIMESALT_ENABLED'):
        strict_env[flag] = '0'
    strict_process = subprocess.Popen(['node', 'cluster.js'], cwd=tmp, env=strict_env,
                                     stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
    strict_base = f'http://127.0.0.1:{strict_port}'
    try:
        for _ in range(100):
            try:
                strict_health = json.load(urllib.request.urlopen(strict_base + '/api/v1/health', timeout=1))
                break
            except (OSError, urllib.error.URLError):
                if strict_process.poll() is not None: raise RuntimeError('strict-mode packaged backend exited early')
                time.sleep(.1)
        else: raise RuntimeError('strict-mode packaged backend did not start')
        strict_probe = json.load(urllib.request.urlopen(strict_base + '/api/v1/resolver-test', timeout=2))
        assert strict_probe['configured'] is False and strict_probe['ok'] is False and strict_probe['mode'] == 'refusing', \
            f'missing resolver URL must not select local resolution: {strict_probe}'
        try:
            request = urllib.request.Request(strict_base + '/api/v1/playback?type=movie&tmdb=550',
                                             headers={'Origin': strict_base, 'User-Agent': 'Mozilla/5.0'})
            urllib.request.urlopen(request, timeout=3)
            raise AssertionError('strict mode unexpectedly started local discovery')
        except urllib.error.HTTPError as error:
            body = json.load(error)
            assert error.code == 503, f'missing resolver must fail closed with 503, got {error.code}: {body}'
            assert 'resolver is misconfigured' in body.get('error', ''), f'unexpected strict-mode error: {body}'
        print('✓ packaged cluster strict mode: missing resolver URL refuses local discovery and returns 503.')
    finally:
        strict_process.terminate()
        try: strict_process.wait(timeout=5)
        except subprocess.TimeoutExpired: strict_process.kill(); strict_process.wait()

    # The optional in-cluster resolver child may also fail at startup. In strict
    # mode the workers must keep using that resolver address and report outage,
    # rather than switching to their in-process source registries.
    class UnavailableResolverHandler(BaseHTTPRequestHandler):
        def _unavailable(self):
            self.send_response(503)
            self.send_header('Content-Type', 'application/json')
            self.end_headers()
            self.wfile.write(b'{"error":"fixture resolver unavailable"}')

        do_GET = _unavailable
        do_POST = _unavailable

        def log_message(self, _format, *_args):
            pass

    blocker = HTTPServer(('127.0.0.1', 0), UnavailableResolverHandler)
    blocker_thread = threading.Thread(target=blocker.serve_forever, daemon=True)
    blocker_thread.start()
    with socket.socket() as sock:
        sock.bind(('127.0.0.1', 0)); strict_child_port = sock.getsockname()[1]
    strict_child_env = dict(strict_env, SERVER_PORT=str(strict_child_port), PORT=str(strict_child_port),
                            ELFURA_CLUSTER_SHARED_RESOLVER='1',
                            ELFURA_RESOLVER_PORT=str(blocker.server_address[1]),
                            ELFURA_RESOLVER_LISTEN='127.0.0.1', ELFURA_RESOLVER_TIMEOUT_MS='300')
    strict_child_process = subprocess.Popen(['node', 'cluster.js'], cwd=tmp, env=strict_child_env,
                                            stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
    strict_child_base = f'http://127.0.0.1:{strict_child_port}'
    try:
        for _ in range(100):
            try:
                json.load(urllib.request.urlopen(strict_child_base + '/api/v1/health', timeout=1))
                break
            except (OSError, urllib.error.URLError):
                if strict_child_process.poll() is not None: raise RuntimeError('strict child packaged backend exited early')
                time.sleep(.1)
        else: raise RuntimeError('strict child packaged backend did not start')
        child_probe = json.load(urllib.request.urlopen(strict_child_base + '/api/v1/resolver-test', timeout=2))
        assert child_probe['configured'] is True and child_probe['reachable'] is False, \
            f'a failed optional resolver child must remain configured in strict mode: {child_probe}'
        try:
            request = urllib.request.Request(strict_child_base + '/api/v1/playback?type=movie&tmdb=550',
                                             headers={'Origin': strict_child_base, 'User-Agent': 'Mozilla/5.0'})
            urllib.request.urlopen(request, timeout=3)
            raise AssertionError('strict mode unexpectedly fell back after the resolver child failed')
        except urllib.error.HTTPError as error:
            body = json.load(error)
            assert error.code == 503 and body.get('reason') == 'resolver-down', \
                f'failed child must produce backend-offline 503, got {error.code}: {body}'
        print('✓ packaged cluster strict mode: a failed optional resolver child stays remote-only and returns backend offline.')
    finally:
        strict_child_process.terminate()
        try: strict_child_process.wait(timeout=5)
        except subprocess.TimeoutExpired: strict_child_process.kill(); strict_child_process.wait()
        blocker.shutdown()
        blocker.server_close()
        blocker_thread.join(timeout=2)
