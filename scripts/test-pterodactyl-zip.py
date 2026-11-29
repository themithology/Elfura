#!/usr/bin/env python3
"""Smoke-test the actual deployment archive over an existing installation."""
import hashlib
import http.cookiejar
import json
import os
from pathlib import Path
import re
import socket
import subprocess
import tempfile
import time
import urllib.error
import urllib.request
import zipfile

root = Path(__file__).resolve().parent.parent
bundle = root / 'elfura-pterodactyl.zip'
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
        assert '.env' not in archive.namelist()
        assert not any(name.startswith('data/') for name in archive.namelist())
    subprocess.run(['unzip', '-o', '-u', '-q', str(bundle), '-d', tmp], check=True)
    with zipfile.ZipFile(bundle) as archive:
        assert hashlib.sha256(stale.read_bytes()).digest() == hashlib.sha256(archive.read('dist/backend/index.js')).digest(), 'old backend was not overwritten'
    assert (target / '.env').read_text() == 'ELFURA_SECRET=test-deploy-password\nALLOWED_ORIGINS=*\n'
    assert (target / 'data/roxy.json').read_text() == persisted
    with socket.socket() as sock:
        sock.bind(('127.0.0.1', 0)); port = sock.getsockname()[1]
    # Panels may run `npm install` at boot. Required runtime payload is local;
    # Source 5 advertises wreq-js only as an optional TLS transport. The native
    # package is intentionally not bundled, so an install failure cannot block boot.
    with zipfile.ZipFile(bundle) as archive:
        names = set(archive.namelist())
        build_info = json.loads(archive.read('build-info.json'))
        source_commit = subprocess.check_output(['git', 'rev-parse', '--short', 'HEAD'], cwd=root, text=True).strip()
        assert build_info.get('commit', '').removesuffix('-dirty') == source_commit, 'bundle build stamp must identify the source revision, not the previous archive build'
        cluster_launcher = archive.read('cluster.js').decode('utf-8')
        assert 'falling back to in-process source resolution' in cluster_launcher, 'cluster bundle must fail open to local resolution when its optional child is unhealthy'
        runtime_package = json.loads(archive.read('package.json'))
        assert 'cluster.js' in names, 'cluster launcher is required for the Pterodactyl main file'
        assert 'dist/backend/sources/dumb-broker.js' in names, 'the resolver-only Dumb Broker client must ship with the build'
        env_example = archive.read('.env.example').decode('utf-8')
        assert 'BROKER_URL=https://middlegay.lovable.app' in env_example, 'the optional broker URL belongs in deployment guidance'
        assert re.search(r'^# FETCH_KEY=', env_example, re.M), 'the broker key must be documented as a server-side secret'
        assert not re.search(r'^(?!#)\s*FETCH_KEY\s*=\s*\S+', env_example, re.M), 'no broker key may be configured in the deployment archive'
        assert runtime_package.get('scripts', {}).get('start') == 'node cluster.js', 'npm start must use the cluster launcher'
        assert runtime_package.get('optionalDependencies', {}).get('wreq-js') == '3.2.0', 'Source 5 TLS transport must remain optional and version-pinned'
        assert 'wreq-js' not in runtime_package.get('dependencies', {}), 'the TLS client must not be required for boot'
        for name in names:
            if name.endswith('/package.json'):
                manifest = json.loads(archive.read(name))
                assert not manifest.get('scripts'), f'{name} still declares lifecycle scripts: {manifest["scripts"]}'
        for prefix in (
            'node_modules/undici/', 'vendor/undici/',
            'node_modules/wreq-js/', 'node_modules/@wreq-js/',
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
        assert source_ids == ['1', '2', '3', '4', '5'], f'unexpected active source manifest: {source_ids}'
        anime_salt_map = 'dist/backend/sources/animesalt-data/anilist-to-animesalt.json'
        anime_salt_license = 'dist/backend/sources/animesalt-data/LICENSE.txt'
        assert anime_salt_map in names, 'the compiled AniList-to-AnimeSalt identity map must ship in the runtime archive'
        assert anime_salt_license in names, 'the bundled identity map must retain its upstream MIT license notice'
        assert archive.getinfo(anime_salt_map).file_size > 50_000, 'the identity map archive entry is unexpectedly empty or truncated'
        license_text = archive.read(anime_salt_license).decode('utf-8')
        assert 'MIT License' in license_text and 'nyyrox2/Zenkai' in license_text, 'upstream identity-map attribution is missing'

    env = dict(os.environ, HOST='127.0.0.1', SERVER_PORT=str(port), ELFURA_CLUSTER_WORKERS='2')
    for flag in ('ELFURA_CITADEL_ENABLED', 'ELFURA_GREYBOX_ENABLED', 'ELFURA_NXSHA_ENABLED', 'ELFURA_VIDLY_ENABLED', 'ELFURA_ANIMESALT_ENABLED'):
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
        assert health['sourceCount'] == 5, f'expected five configured sources, got {health.get("sourceCount")}'
        assert not re.search(r'source-\d+', json.dumps(health)), 'public health must not expose source IDs'
        assert not re.search(r'animesalt|ravok\.buzz', json.dumps(health), re.I), 'public health must not expose provider names or upstream hosts'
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

        print('✓ ZIP upgrade preserves operator data, starts the five-source two-worker single-server runtime without a resolver sidecar, keeps Source 5 TLS optional, and omits legacy egress/proxy payloads.')
    finally:
        process.terminate()
        try: process.wait(timeout=5)
        except subprocess.TimeoutExpired: process.kill(); process.wait()
