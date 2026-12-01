#!/usr/bin/env python3
"""Actual HTTP/toolbox UI verification using owned loopback services and X196.

Never prints request data, tokens, driver exception messages, or environment.
The outer process supplies a private HOME/XDG/DBus and removes it afterwards.
"""
import argparse
import base64
import hashlib
import http.server
import json
import os
from pathlib import Path
import re
import secrets
import signal
import struct
import subprocess
import sys
import tempfile
import threading
import time
import traceback
import urllib.parse
import urllib.request
import zlib

sys.path.insert(0, str(Path(__file__).parent))
from desktop_driver import Driver, ELEMENT, free_port, request_native_close
from http.client import RemoteDisconnected

ROOT = Path(__file__).resolve().parents[1]
APP_VERSION = json.loads((ROOT / 'package.json').read_text())['version']


def open_workbench(driver, label):
    tab = driver.js(
        "return [...document.querySelectorAll('.workspace-tabs [role=tab]')]"
        ".find(tab=>tab.textContent.startsWith(arguments[0]));", label
    )
    if tab:
        driver.click(tab)
    else:
        driver.select('[aria-label=工具类型]', label)
        driver.click(driver.element('button[aria-label=打开工具]'))



class ReadDriver(Driver):
    """Only condition reads may recover transport loss; actions remain one-shot."""
    read_retries = 0

    def wait(self, script, *args, timeout=15):
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            try:
                value = self.js(script, *args)
                if value:
                    return value
            except (RemoteDisconnected, ConnectionResetError):
                self.read_retries += 1
            time.sleep(.1)
        raise AssertionError('read-only desktop condition timed out')


class HttpFixture:
    """Request observations remain memory-only; response deliberately omits secrets."""
    binary = b'\x00\xffOPS\x80'

    def __init__(self):
        self.rows = []
        self.release = threading.Event()
        fixture = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, *_args):
                pass

            def handle_request(self):
                parsed = urllib.parse.urlsplit(self.path)
                body = self.rfile.read(int(self.headers.get('Content-Length', '0')))
                row = {'method': self.command, 'path': parsed.path,
                       'query': urllib.parse.parse_qs(parsed.query), 'body': body,
                       'repeatedHeaders': self.headers.get_all('X-Repeat', []),
                       'headers': {name.lower(): value for name, value in self.headers.items()}}
                fixture.rows.append(row)
                status, content_type = 200, 'application/json'
                response = json.dumps({'fixtureTag': 'owned-http-fixture',
                                       'marker': row['query'].get('marker', [''])[0],
                                       'method': self.command,
                                       'contentType': self.headers.get('Content-Type', '')}).encode()
                if parsed.path == '/slow':
                    fixture.release.wait(12)
                elif parsed.path == '/status/418':
                    status = 418
                elif parsed.path == '/redirect':
                    self.send_response(302)
                    self.send_header('Location', '/redirect-target')
                    self.send_header('Content-Length', '0')
                    self.end_headers()
                    return
                elif parsed.path == '/binary':
                    content_type, response = 'application/octet-stream', fixture.binary
                elif parsed.path == '/html':
                    content_type, response = 'text/html', b'<script>window.__fixtureExecuted=true</script>'
                try:
                    self.send_response(status)
                    self.send_header('Content-Type', content_type)
                    self.send_header('X-Owned-Fixture', 'yes')
                    self.send_header('Content-Length', str(len(response)))
                    self.end_headers()
                    self.wfile.write(response)
                except (BrokenPipeError, ConnectionResetError):
                    pass

            do_GET = do_POST = do_PUT = do_PATCH = do_DELETE = do_OPTIONS = handle_request

        self.server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        self.server.daemon_threads = True
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)

    @property
    def base(self):
        return f'http://127.0.0.1:{self.server.server_port}'

    def start(self):
        self.thread.start()
        return self

    def close(self):
        self.release.set()
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(5)


def condition(predicate, timeout=12):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if predicate():
            return
        time.sleep(.1)
    raise AssertionError('owned fixture condition timed out')


def inside(application, output, media_download_only=False):
    assert os.environ['DISPLAY'] == ':196'

    def interrupted(_signal, _frame):
        raise InterruptedError('owned desktop runner interrupted')

    signal.signal(signal.SIGTERM, interrupted)
    private = Path(os.environ['HOME'])
    report = {'status': 'running', 'ui': [], 'appRuns': [], 'measurements': {},
              'scope': 'actual application; private HOME/XDG/DBus/keyring/X196; owned loopback HTTP'}
    processes, logs, owned = [], [], []
    driver = fixture = None
    stage = 'startup'
    token = 'owned-' + secrets.token_hex(32)
    keyring_login = secrets.token_hex(36).encode()
    xd = os.environ.get('OPSPIER_XDOTOOL', 'xdotool')

    def check(name):
        report['ui'].append(name)
        print('PASS ui: ' + name, flush=True)

    def launch(command, name, stdin=None):
        log = (output / name).open('wb')
        logs.append(log)
        process = subprocess.Popen(command, cwd=private, stdin=stdin, stdout=log,
                                   stderr=log, start_new_session=True)
        processes.append(process)
        return process

    def app_pids():
        rows = subprocess.check_output(['ps', '-eo', 'pid,pgid,comm'], text=True).splitlines()[1:]
        return [int(parts[0]) for row in rows if len(parts := row.split()) >= 3
                and int(parts[1]) == webdriver.pid and parts[2] == 'opspier']

    def start_app(label):
        session = driver.call('POST', '/session', {'capabilities': {'alwaysMatch': {
            'browserName': 'wry', 'tauri:options': {'application': str(application)}}}})
        driver.sid = session['sessionId']
        driver.cmd('POST', '/timeouts', {'script': 30000, 'implicit': 0, 'pageLoad': 30000})
        driver.cmd('POST', '/window/rect', {'width': 1550, 'height': 1100, 'x': 20, 'y': 10})
        driver.wait("return document.title==='OpsPier '+arguments[0]", APP_VERSION)
        pids = app_pids()
        assert len(pids) == 1, 'one owned application per session'
        owned.extend(pids)
        sha = hashlib.sha256(Path(f'/proc/{pids[0]}/exe').read_bytes()).hexdigest()
        assert sha == hashlib.sha256(application.read_bytes()).hexdigest()
        report['appRuns'].append({'stage': label, 'pid': pids[0], 'sha256': sha})
        open_workbench(driver, 'HTTP 请求调试')
        driver.element('input[aria-label=请求URL]')

    def stop_app():
        driver.cmd('DELETE', '')
        driver.sid = ''
        condition(lambda: not app_pids())

    def fill(label, value):
        driver.fill(f'.http-panel [aria-label="{label}"]', value)

    def response_contains(marker):
        return driver.wait("return [...document.querySelectorAll('textarea[aria-label=响应Body]')].some(e=>e.getClientRects().length&&e.value.includes(arguments[0]))", marker)

    def request_tab(name):
        driver.click(driver.wait("return [...document.querySelectorAll('.http-main [role=tab]')].find(e=>e.getClientRects().length&&e.textContent===arguments[0])", name))

    def choose_action(trigger, label):
        driver.click(driver.element(f'.http-panel button[aria-label="{trigger}"]'))
        item=driver.wait(
            "return [...document.querySelectorAll('[role=menuitem]')].find(e=>e.getClientRects().length&&e.getAttribute('aria-disabled')!=='true'&&e.textContent.trim()===arguments[0])",
            label,
        )
        driver.click(item)

    def import_curl(text):
        choose_action('导入请求', '导入 cURL')
        driver.fill('textarea[aria-label=cURL内容]', text)
        driver.click(driver.wait("return [...document.querySelectorAll('.ant-modal button.ant-btn-primary')].find(e=>e.getClientRects().length&&!e.disabled)"))
        driver.wait("return ![...document.querySelectorAll('.ant-modal')].some(e=>e.getClientRects().length)")

    def modal_button(text):
        driver.click(driver.wait("return [...document.querySelectorAll('.ant-modal button')].find(e=>e.getClientRects().length&&e.textContent.replace(/\\s/g,'')===arguments[0])", text))

    try:
        assert not Path('/tmp/.X11-unix/X196').exists() and not Path('/tmp/.X196-lock').exists(), 'private display occupied'
        launch([os.environ.get('OPSPIER_XVFB', 'Xvfb'), ':196', '-screen', '0', '1900x1200x24', '-nolisten', 'tcp', '-ac'], 'xvfb.log')
        condition(lambda: Path('/tmp/.X11-unix/X196').exists())
        daemon = launch(['gnome-keyring-daemon', '--foreground', '--unlock', '--components=secrets',
                         '--control-directory', str(private / 'run/keyring')], 'keyring.log', subprocess.PIPE)
        daemon.stdin.write(keyring_login + b'\n')
        daemon.stdin.close()

        def keyring_ready():
            result = subprocess.run(['gdbus', 'call', '--session', '--dest', 'org.freedesktop.DBus',
                                     '--object-path', '/org/freedesktop/DBus', '--method',
                                     'org.freedesktop.DBus.NameHasOwner', 'org.freedesktop.secrets'],
                                    capture_output=True, timeout=3)
            return result.returncode == 0 and b'true' in result.stdout

        condition(keyring_ready)
        fixture = HttpFixture().start()
        port, native = free_port(), free_port()
        webdriver = launch([os.environ.get('OPSPIER_TAURI_DRIVER', 'tauri-driver'), '--port', str(port),
                            '--native-port', str(native), '--native-host', '127.0.0.1', '--native-driver',
                            os.environ.get('OPSPIER_WEBKIT_DRIVER', 'WebKitWebDriver')], 'driver.log')
        driver = ReadDriver(port)

        def driver_ready():
            try:
                driver.call('GET', '/status')
                return True
            except (OSError, RuntimeError):
                return False

        condition(driver_ready)
        start_app('initial')
        if media_download_only:
            stage = 'media-download'
            verify_media_downloads(driver, check, private, report)
            stop_app()
            report['status'] = 'passed'
            return 0
        stage = 'compact-workspace-controls'
        assert driver.js(
            "const panel=document.querySelector('.http-panel');"
            "const buttons=[...panel.querySelectorAll('.http-address-bar button')];"
            "return panel.querySelector('button[aria-label=集合操作]')"
            " &&panel.querySelector('.http-request-tabs button[aria-label=导入请求]')"
            " &&panel.querySelector('button[aria-label=请求设置]')"
            " &&buttons.length===1&&buttons[0].getAttribute('aria-label')==='发送请求';"
        ), 'consolidated controls should be present and idle action must be Send only'
        driver.cmd('POST','/window/rect',{'width':1040,'height':720})
        assert driver.js(
            "const main=document.querySelector('.http-main'), sidebar=document.querySelector('.http-sidebar');"
            "return main.scrollWidth<=main.clientWidth+1&&sidebar.scrollWidth<=sidebar.clientWidth+1;"
        ), 'HTTP workbench must fit the minimum desktop width'
        driver.click(driver.element('.http-panel button[aria-label=请求设置]'))
        driver.fill('[aria-label=HTTP超时毫秒]', '15000')
        choose_action('集合操作','刷新列表')
        assert driver.js("return !document.querySelector('.http-panel .http-address-bar button[aria-label=取消请求]')")
        driver.screenshot(output/'00-http-compact.png')
        driver.cmd('POST','/window/rect',{'width':1550,'height':1100})
        check('compact-HTTP-controls-at-minimum-window-width-and-request-settings-popover')

        stage = 'tab-response-binding'
        fill('请求名称', 'Alpha')
        fill('请求URL', fixture.base + '/slow?marker=alpha')
        driver.button('发送')
        condition(lambda: any(row['path'] == '/slow' for row in fixture.rows))
        driver.button('新请求')
        fill('请求名称', 'Beta')
        fill('请求URL', fixture.base + '/echo?marker=beta')
        driver.button('发送')
        response_contains('beta')
        fixture.release.set()
        request_tab('Alpha')
        response_contains('alpha')
        request_tab('Beta')
        response_contains('beta')
        assert sum(row['query'].get('marker') == ['alpha'] for row in fixture.rows) == 1
        assert sum(row['query'].get('marker') == ['beta'] for row in fixture.rows) == 1
        driver.click(driver.element('.http-response button[aria-label=复制响应]'))
        condition(lambda: 'beta' in driver.ipc('plugin:clipboard-manager|read_text'))
        driver.screenshot(output / '01-http-tab-binding.png')
        check('concurrent-request-responses-stay-bound-to-own-tabs')

        stage = 'repeated-headers'
        import_curl(f"curl '{fixture.base}/echo?marker=repeat' "
                    "-H 'X-Repeat: first:with-colon' -H 'x-repeat: second' -H 'X-Repeat;'")
        driver.button('发送')
        response_contains('repeat')
        assert fixture.rows[-1]['repeatedHeaders'] == ['first:with-colon', 'second', '']
        check('same-name-request-headers-reach-the-server-in-original-order')
        request_tab('Beta')

        stage = 'cancel'
        fixture.release.clear()
        fill('请求URL', fixture.base + '/slow?marker=cancel')
        driver.button('发送')
        condition(lambda: any(row['query'].get('marker') == ['cancel'] for row in fixture.rows))
        assert driver.js(
            "const buttons=[...document.querySelectorAll('.http-address-bar button')];"
            "return buttons.length===1&&buttons[0].getAttribute('aria-label')==='取消请求';"
        ), 'the running request should show only the cancel action'
        driver.button('取消')
        driver.wait("return [...document.querySelectorAll('.http-main .ant-alert-error')].some(e=>e.getClientRects().length)")
        fixture.release.set()
        fill('请求URL', fixture.base + '/echo?marker=after-cancel')
        driver.button('发送')
        response_contains('after-cancel')
        assert sum(row['query'].get('marker') == ['cancel'] for row in fixture.rows) == 1
        check('cancel-finishes-own-run-and-next-request-remains-usable')

        stage = 'status-redirect-binary-html'
        fill('请求URL', fixture.base + '/status/418')
        driver.button('发送')
        driver.wait("return [...document.querySelectorAll('.http-response .ant-tag')].some(e=>e.textContent.includes('418'))")
        fill('请求URL', fixture.base + '/redirect')
        driver.button('发送')
        driver.wait("return [...document.querySelectorAll('.http-response .ant-tag')].some(e=>e.textContent.includes('302'))")
        assert not any(row['path'] == '/redirect-target' for row in fixture.rows)
        fill('请求URL', fixture.base + '/binary')
        driver.button('发送')
        response_contains(base64.b64encode(fixture.binary).decode())
        driver.text('二进制（Base64）')
        fill('请求URL', fixture.base + '/html')
        driver.button('发送')
        response_contains('<script>')
        assert not driver.js('return !!window.__fixtureExecuted')
        check('HTTP-error-status-no-auto-redirect-binary-base64-and-inert-HTML')

        stage = 'curl-multipart'
        upload = private / 'owned-upload-中文.bin'
        upload.write_bytes(b'owned-multipart\x00\xff\xe4\xb8\xad')
        import_curl("curl -F 'note=hello' -F 'upload=@" + str(upload) + "' " + fixture.base + '/echo?marker=multipart')
        driver.button('发送')
        response_contains('multipart')
        multipart = next(row for row in reversed(fixture.rows) if row['query'].get('marker') == ['multipart'])
        report['measurements']['multipartObservation'] = {'method': multipart['method'], 'headerNames': list(multipart['headers']), 'contentType': multipart['headers'].get('content-type', '')}
        assert multipart['method'] == 'POST' and 'multipart/form-data; boundary=' in multipart['headers'].get('content-type', '')
        assert upload.read_bytes() in multipart['body'] and b'name="note"' in multipart['body'] and b'hello' in multipart['body']
        check('curl-import-multipart-sends-owned-file-exact-bytes')

        stage = 'openapi-local-import'
        before_import = len(fixture.rows)
        choose_action('导入请求', '导入 OpenAPI')
        driver.fill('textarea[aria-label=OpenAPI文档]', json.dumps({
            'openapi': '3.0.3', 'info': {'title': 'Owned API', 'version': '1'},
            'servers': [{'url': fixture.base}], 'paths': {'/echo': {'get': {
                'summary': 'OpenApiGui', 'parameters': [{'name': 'marker', 'in': 'query',
                    'required': True, 'schema': {'type': 'string'}, 'example': 'openapi'}]}}}}))
        driver.click(driver.wait("return [...document.querySelectorAll('.ant-modal button.ant-btn-primary')].find(e=>e.getClientRects().length&&!e.disabled)"))
        driver.wait("return document.querySelector('input[aria-label=请求名称]')?.value==='OpenApiGui'")
        assert len(fixture.rows) == before_import, 'OpenAPI import must not access server'
        driver.button('发送')
        response_contains('openapi')
        check('OpenAPI-local-document-import-is-offline-and-explicit-send-uses-imported-query')

        stage = 'vault-environment-save'
        fill('请求名称', 'VaultRequest')
        fill('请求URL', '{{baseUrl}}/echo?marker=vault')
        driver.click(driver.element('.http-sidebar button[aria-label=管理环境变量]'))
        driver.click(driver.element('.ant-modal .ant-tabs-nav-add'))
        driver.fill('.ant-modal input[aria-label=环境名称]', 'GUI环境')
        modal_button('添加字段')
        driver.fill('.ant-modal input[aria-label="第 1 项名称"]', 'baseUrl')
        driver.fill('.ant-modal input[aria-label="第 1 项值"]', fixture.base)
        modal_button('添加字段')
        driver.fill('.ant-modal input[aria-label="第 2 项名称"]', 'apiToken')
        driver.fill('.ant-modal input[aria-label="第 2 项值"]', token)
        driver.button('完成')
        driver.button('认证')
        driver.select('[aria-label=HTTP认证类型]', 'Bearer Token')
        fill('Bearer Token', '{{apiToken}}')
        driver.button('发送')
        response_contains('vault')
        assert fixture.rows[-1]['headers'].get('authorization') == 'Bearer ' + token
        fill('API集合名称', 'GUI owned collection')
        driver.click(driver.element('.http-sidebar button[aria-label=保存集合]'))
        driver.text('集合已保存到系统凭据服务。')
        check('environment-substitution-and-explicit-save-use-real-system-vault')
        fill('API集合名称', 'GUI owned copy')
        choose_action('集合操作','另存为')
        condition(lambda: {x['name'] for x in driver.ipc('http_library_list')}=={'GUI owned collection','GUI owned copy'})
        choose_action('集合操作','删除已保存集合')
        driver.text('删除已保存的集合？')
        driver.click(driver.wait("return [...document.querySelectorAll('.ant-modal button.ant-btn-primary')].find(e=>e.getClientRects().length&&!e.disabled)"))
        driver.text('已删除保存版本，当前编辑内容保留。')
        assert {x['name'] for x in driver.ipc('http_library_list')}=={'GUI owned collection'}
        choose_action('集合操作','新集合')
        driver.button('放弃修改')
        driver.wait("return document.querySelector('.http-sidebar input[aria-label=API集合名称]')?.value==='我的 API 集合'")
        check('collection-menu-saves-a-copy-deletes-it-and-starts-a-new-document')
        stop_app()
        start_app('vault-reopen')
        driver.select('[aria-label=打开已保存API集合]', 'GUI owned collection')
        driver.wait("return document.querySelector('input[aria-label=请求名称]')?.value==='Alpha'")
        request_tab('VaultRequest')
        driver.select('[aria-label=API环境]', 'GUI环境')
        driver.button('发送')
        response_contains('vault')
        assert fixture.rows[-1]['headers'].get('authorization') == 'Bearer ' + token
        check('saved-collection-and-environment-reopen-after-real-application-restart')

        stage = 'toolbox'
        verify_toolbox(driver, check, fixture, report)
        verify_media_downloads(driver, check, private, report)
        driver.screenshot(output / '02-toolbox-QRCode.png')
        open_workbench(driver, 'HTTP 请求调试')
        driver.wait("return document.querySelector('input[aria-label=请求URL]')?.value==='{{baseUrl}}/echo?marker=vault'")
        response_contains('vault')
        check('switching-desktop-workspaces-preserves-HTTP-request-and-response')

        stage = 'native-close'
        pids = app_pids()
        assert len(pids) == 1
        windows = subprocess.check_output([xd, 'search', '--all', '--pid', str(pids[0]), '--name', 'OpsPier'], text=True).split()
        windows = [w for w in windows if '运维工作台' in subprocess.check_output([xd, 'getwindowname', w], text=True)]
        assert len(windows) == 1
        request_native_close(int(windows[0]))
        condition(lambda: not app_pids())
        driver.sid = ''
        check('native-window-close-exits-owned-application')
        stage = 'secret-files'
        metadata = private / 'config/com.aic.ops/http-library-v1.json'
        assert metadata.is_file() and 'VaultRequest' not in metadata.read_text()
        profiles = private / 'config/com.aic.ops/profiles-v1.json'
        assert not profiles.exists() or 'httpworkspace' not in profiles.read_text()
        check('HTTP collection metadata stays separate from connection profiles')
        needles = [token.encode(), keyring_login]
        variants = needles + [base64.b64encode(value) for value in needles]
        inspected = 0
        for base in [private, output]:
            for path in base.rglob('*'):
                if path.is_file():
                    inspected += 1
                    assert not any(value in path.read_bytes() for value in variants), 'synthetic secret in ordinary file'
        report['measurements'].update(inspectedFiles=inspected, ownedHttpRequests=len(fixture.rows))
        check('no-plaintext-or-base64-synthetic-secrets-in-config-cache-log-or-keyring-files')
        report['status'] = 'passed'
    except Exception as error:
        report.update(status='failed', phase=stage, failureType=type(error).__name__,
                      failureStack=[{'file': Path(frame.filename).name, 'line': frame.lineno, 'function': frame.name}
                                    for frame in traceback.extract_tb(error.__traceback__)])
        print('FAIL ' + stage + ' (' + type(error).__name__ + ')', flush=True)
    finally:
        if driver and driver.sid:
            try:
                driver.cmd('DELETE', '')
            except Exception:
                pass
        if fixture:
            fixture.close()
        for process in reversed(processes):
            if process.poll() is None:
                try:
                    os.killpg(process.pid, signal.SIGTERM)
                except ProcessLookupError:
                    pass
        for process in processes:
            try:
                process.wait(5)
            except subprocess.TimeoutExpired:
                os.killpg(process.pid, signal.SIGKILL)
                process.wait()
        for log in logs:
            log.close()
        report['measurements']['webdriverReadRetries'] = driver.read_retries if driver else 0
        report['cleanupEvidence'] = {'launchedProcessesExited': all(p.poll() is not None for p in processes),
                                     'ownedApplicationsExited': all(not Path(f'/proc/{pid}').exists() for pid in owned),
                                     'display196SocketRemoved': not Path('/tmp/.X11-unix/X196').exists(),
                                     'ownedHttpListenerClosed': fixture is None or fixture.server.fileno() == -1}
        (output / 'report.json').write_text(json.dumps(report, ensure_ascii=False, indent=2) + '\n')
    return 0 if report['status'] == 'passed' and all(report['cleanupEvidence'].values()) else 1


def verify_toolbox(driver, check, fixture, report):
    """Execute real browser Workers; Node-only results cannot establish WebKit support."""
    open_workbench(driver, '开发工具箱')
    driver.element('.toolbox-panel')

    def select(name):
        driver.click(driver.wait("return [...document.querySelectorAll('.toolbox-nav-button')].find(e=>e.textContent===arguments[0])", name))

    def fill(label, text):
        driver.fill(f'.toolbox-panel [aria-label="{label}"]', text)

    def run():
        driver.click(driver.element('[data-testid=toolbox-run]'))
        return driver.wait("return document.querySelector('[aria-label=工具结果]')?.value", timeout=12)

    select('格式化')
    fill('工具输入', '{"gui":true,"items":[1,2]}')
    result = run()
    assert json.loads(result) == {'gui': True, 'items': [1, 2]} and '\n' in result
    check('WebKit-real-Worker-formats-JSON')
    driver.select('.toolbox-panel [aria-label=JSON结果视图]', '结构树')
    driver.element('.toolbox-json-tree')
    driver.button('全部展开')
    driver.wait("return [...document.querySelectorAll('.toolbox-json-tree details')].every(e=>e.open)")
    driver.click(driver.element('[aria-label="复制值 /items/1"]'))
    condition(lambda: driver.ipc('plugin:clipboard-manager|read_text') == '2')
    driver.click(driver.element('[aria-label="复制字段 /gui"]'))
    condition(lambda: driver.ipc('plugin:clipboard-manager|read_text') == '"gui": true')
    driver.button('折叠分支')
    driver.wait("return [...document.querySelectorAll('.toolbox-json-tree details')].filter(e=>e!==document.querySelector('.toolbox-json-tree details')).every(e=>!e.open)")
    driver.select('.toolbox-panel [aria-label=JSON结果视图]', '文本')
    check('JSON-tree-expansion-collapse-value-and-field-copy-have-native-clipboard-readback')

    select('编码 / 解码')
    text = 'GUI 中文 😀'
    fill('工具输入', text)
    encoded = run()
    assert encoded == base64.b64encode(text.encode()).decode()
    driver.select('.toolbox-panel [aria-label=方向]', 'decode')
    fill('工具输入', encoded)
    assert run() == text
    check('WebKit-real-Worker-UTF8-Base64-roundtrip')

    select('Hash / HMAC')
    fill('工具输入', 'abc')
    assert run() == hashlib.sha256(b'abc').hexdigest()
    select('JSONPath 查询')
    fill('工具输入', '{"items":[{"id":1},{"id":3}]}')
    fill('JSONPath表达式', '$.items[?(@.id > 1)].id')
    assert json.loads(run()) == [3]
    check('WebKit-Worker-Hash-and-JSONPath-filter-execute-without-browser-syntax-error')

    select('JSON Schema 校验')
    fill('工具输入', '{"name":"GUI"}')
    fill('JSON Schema', '{"type":"object","required":["name"],"properties":{"name":{"type":"string"}},"additionalProperties":false}')
    assert '校验通过' in run()
    fill('工具输入', '{"name":42}')
    invalid = run()
    assert '校验通过' not in invalid and ('type' in invalid or 'string' in invalid)
    check('WebKit-Worker-JSON-Schema-valid-and-invalid-under-actual-CSP')

    select('正则测试')
    fill('工具输入', 'abc123def456')
    fill('正则表达式（不带两侧 /）', r'(?<digits>\d+)')
    parsed = json.loads(run())
    assert [item['groups']['digits'] for item in parsed['matches']] == ['123', '456']
    attempts = []
    timeout_exercised = False
    for length, expression in [(40, '(a+)+$')]:
        fill('工具输入', 'a' * length + '!')
        fill('正则表达式（不带两侧 /）', expression)
        started = time.monotonic()
        driver.click(driver.element('[data-testid=toolbox-run]'))
        outcome = driver.wait("const body=document.querySelector('[aria-label=工具结果]')?.value;const alert=[...document.querySelectorAll('.toolbox-panel .ant-alert-error')].map(e=>e.textContent).join(' ');return body||alert?{body,alert}:null", timeout=12)
        kind = 'completed-within-budget'
        if '超时' in outcome['alert']:
            kind = 'worker-timeout'
            timeout_exercised = True
        elif outcome['alert']:
            assert re.search(r'limit|backtrack|stack|recursion|complex|回溯|上限|复杂|限额', outcome['alert'], re.I), 'unexpected regex error category'
            kind = 'engine-limit-rejection'
        else:
            assert json.loads(outcome['body'])['matches'] == []
        attempts.append({'inputLength': length + 1, 'outcome': kind, 'elapsedMs': round((time.monotonic() - started) * 1000)})
        if kind != 'completed-within-budget':
            break
    report['measurements']['adversarialRegex'] = attempts
    if not timeout_exercised:
        report.setdefault('notVerified', []).append('Regex Worker timeout termination was not reached: the real WebKit engine completed or rejected all bounded adversarial patterns earlier')
    select('UUID v4')
    fill('数量', '3')
    identifiers = run().splitlines()
    assert len(set(identifiers)) == 3 and all(re.fullmatch(r'[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}', value) for value in identifiers)
    check('WebKit-regex-named-groups-adversarial-pattern-responsiveness-and-subsequent-UUID')

    select('Markdown 预览 / 微信富文本')
    fill('Markdown源码', '# GUI preview\n\n![blocked](' + fixture.base + '/markdown-image)\n\n<script>window.__markdownExecuted=true</script>')
    driver.wait("return document.querySelector('.toolbox-markdown')?.textContent.includes('GUI preview')")
    assert not driver.js("return !!document.querySelector('.toolbox-markdown img, .toolbox-markdown script')||!!window.__markdownExecuted")
    assert not any(row['path'] == '/markdown-image' for row in fixture.rows)
    driver.button('复制富文本')
    notice = driver.wait("return document.querySelector('.toolbox-special .ant-alert')?.textContent")
    rich_notice = '已复制富文本' in notice
    clipboard = native_html_clipboard()
    report['measurements']['markdownRichClipboard'] = {'successNotice': rich_notice, 'nativeReaderAvailable': clipboard.get('available', False), 'htmlReadbackVerified': bool(clipboard.get('hasHeading'))}
    assert rich_notice, 'rich-text copy must report successful native HTML write'
    if clipboard.get('available'):
        assert clipboard.get('hasHeading'), 'native X11 HTML clipboard must contain the rendered heading'
    if rich_notice and clipboard.get('hasHeading'):
        check('Markdown-rich-copy-has-success-notice-and-HTML-clipboard-readback')
    else:
        report.setdefault('notVerified', []).append('Markdown native HTML clipboard readback was not confirmed; WebKit navigator.clipboard is not used as evidence of the native selection')
    select('格式化')
    driver.wait("return document.querySelector('[aria-label=工具输入]')?.value===arguments[0]", '{"gui":true,"items":[1,2]}')
    check('Markdown-inert-preview-blocks-remote-images-and-per-tool-drafts-persist')

    # A real PNG is assigned as a File to the native WebKit file input. Its bytes
    # pass through the product's File/arrayBuffer/FileReader/Canvas code paths.
    png = png_fixture(32, 24)

    def choose_png(label):
        driver.js("const bytes=Uint8Array.from(atob(arguments[0]),c=>c.charCodeAt(0));const data=new DataTransfer();data.items.add(new File([bytes],'owned-gui.png',{type:'image/png'}));const input=document.querySelector('input[aria-label=\"'+arguments[1]+'\"]');input.files=data.files;input.dispatchEvent(new Event('change',{bubbles:true}));", base64.b64encode(png).decode(), label)

    select('文件 / 图片 Base64')
    choose_png('工具箱文件')
    driver.wait("return document.querySelector('[aria-label=文件Base64内容]')?.value===arguments[0]", 'data:image/png;base64,' + base64.b64encode(png).decode())
    driver.wait("return [...document.querySelectorAll('img[alt=Base64本地图片预览]')].some(e=>e.complete&&e.naturalWidth===32&&e.naturalHeight===24)")
    check('WebKit-real-File-PNG-Base64-and-decoded-preview-dimensions')

    select('图片压缩')
    choose_png('工具箱图片')
    driver.wait("return [...document.querySelectorAll('img[alt=本地原图]')].some(e=>e.complete&&e.naturalWidth===32&&e.naturalHeight===24)")
    fill('图片最长边', '16')
    driver.select('.toolbox-panel [aria-label=图片输出格式]', 'image/png')
    driver.button('压缩图片')
    driver.wait("return [...document.querySelectorAll('img[alt=本地压缩图片]')].some(e=>e.complete&&e.naturalWidth===16&&e.naturalHeight===12&&e.src.startsWith('data:image/png;base64,'))")
    check('WebKit-createImageBitmap-Canvas-compresses-32x24-PNG-to-16x12')

    select('二维码')
    fill('二维码内容', fixture.base + '/qr-must-not-fetch')
    driver.button('生成二维码')
    driver.wait("return [...document.querySelectorAll('.toolbox-qr canvas')].some(e=>e.width>0&&e.height>0)")
    driver.wait("const c=document.querySelector('.toolbox-qr canvas');const p=c?.getContext('2d')?.getImageData(0,0,c.width,c.height).data;return p&&p.some((v,i)=>i%4===3&&v>0)")
    pixels = driver.js("const c=document.querySelector('.toolbox-qr canvas');const p=c.getContext('2d').getImageData(0,0,c.width,c.height).data;let dark=0,light=0;for(let i=0;i<p.length;i+=4){const a=p[i+3]/255;const sum=(p[i]+p[i+1]+p[i+2])*a+765*(1-a);if(sum<200)dark++;if(sum>700)light++;}return {width:c.width,height:c.height,darkPixels:dark,lightPixels:light}")
    report['measurements']['qrCanvasPixels'] = pixels
    assert pixels['darkPixels'] > 200 and pixels['lightPixels'] > 200, 'QRCode needs visible dark modules and light background'
    qr_png = driver.js("return document.querySelector('.toolbox-qr canvas').toDataURL('image/png')")
    assert qr_png.startswith('data:image/png;base64,') and base64.b64decode(qr_png.split(',', 1)[1]).startswith(b'\x89PNG\r\n\x1a\n')
    assert not any(row['path'] == '/qr-must-not-fetch' for row in fixture.rows)
    check('WebKit-QRCode-real-visible-dark-light-canvas-PNG-without-fetching-content-URL')


def verify_media_downloads(driver, check, private, report):
    open_workbench(driver, '开发工具箱')
    downloads = private / 'Downloads'

    def select(name):
        driver.click(driver.wait("return [...document.querySelectorAll('.toolbox-nav-button')].find(e=>e.textContent===arguments[0])", name))

    def choose_png(label):
        driver.js("const data=new DataTransfer();data.items.add(new File([Uint8Array.from(atob(arguments[0]),c=>c.charCodeAt(0))],'owned-download.png',{type:'image/png'}));const e=document.querySelector('input[aria-label=\"'+arguments[1]+'\"]');e.files=data.files;e.dispatchEvent(new Event('change',{bubbles:true}));", base64.b64encode(png_fixture(32, 24)).decode(), label)

    def download(button, name, expected):
        target = downloads / name
        assert not target.exists(), 'each owned download destination starts absent'
        driver.button(button)
        report['measurements']['lastDownload'] = {'button': button, 'expectedName': name}
        try:
            condition(target.is_file, timeout=6)
        finally:
            report['measurements']['lastDownload']['files'] = [{'name': p.name, 'bytes': p.stat().st_size} for p in downloads.iterdir() if p.is_file()]
        actual = target.read_bytes()
        assert actual == expected, 'downloaded file must match the actual generated bytes'
        report['measurements'].setdefault('downloads', []).append({'name': name, 'bytes': len(actual), 'sha256': hashlib.sha256(actual).hexdigest()})

    select('文件 / 图片 Base64')
    choose_png('工具箱文件')
    driver.wait("return document.querySelector('[aria-label=文件Base64内容]')?.value.startsWith('data:image/png;base64,')")
    download('还原并下载文件', 'decoded-file.bin', png_fixture(32, 24))
    check('Base64-download-creates-owned-file-with-exact-original-PNG-bytes')

    select('图片压缩')
    choose_png('工具箱图片')
    driver.wait("return [...document.querySelectorAll('img[alt=本地原图]')].some(e=>e.complete&&e.naturalWidth===32)")
    driver.fill('[aria-label=图片最长边]', '16')
    driver.select('[aria-label=图片输出格式]', 'image/png')
    driver.button('压缩图片')
    compressed = driver.wait("const e=document.querySelector('img[alt=本地压缩图片]');return e?.complete&&e.naturalWidth===16?e.src:null")
    download('下载结果', 'compressed.png', base64.b64decode(compressed.split(',', 1)[1]))
    check('Canvas-compressed-PNG-download-persists-exact-generated-bytes')

    select('二维码')
    driver.fill('[aria-label=二维码内容]', 'owned-download-QR')
    driver.button('生成二维码')
    driver.wait("const c=document.querySelector('.toolbox-qr canvas');return c&&c.getContext('2d').getImageData(0,0,c.width,c.height).data.some((v,i)=>i%4===3&&v>0)")
    qr = driver.js("return document.querySelector('.toolbox-qr canvas').toDataURL('image/png')")
    download('下载PNG', 'opspier-qrcode.png', base64.b64decode(qr.split(',', 1)[1]))
    check('QRCode-download-persists-exact-generated-PNG')


def png_fixture(width, height):
    def chunk(kind, data):
        return struct.pack('>I', len(data)) + kind + data + struct.pack('>I', zlib.crc32(kind + data) & 0xffffffff)

    raw = b''.join(b'\x00' + b'\x33\x88\xcc\xff' * width for _ in range(height))
    return b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', struct.pack('>IIBBBBB', width, height, 8, 6, 0, 0, 0)) + chunk(b'IDAT', zlib.compress(raw)) + chunk(b'IEND', b'')


def native_html_clipboard():
    """Read the isolated X11 selection through GTK, independently of WebKit APIs."""
    script = """import json
try:
 import gi
 gi.require_version('Gtk','3.0')
 from gi.repository import Gtk,Gdk
 Gtk.init([])
 selection=Gtk.Clipboard.get(Gdk.SELECTION_CLIPBOARD).wait_for_contents(Gdk.Atom.intern('text/html',False))
 data=bytes(selection.get_data()) if selection else b''
 print(json.dumps({'available':True,'hasHeading':b'GUI preview' in data and b'<h1' in data.lower(),'htmlBytes':len(data)}))
except Exception:
 print(json.dumps({'available':False}))
"""
    try:
        result = subprocess.run(['/usr/bin/python3', '-c', script], capture_output=True, timeout=5, check=True)
        return json.loads(result.stdout)
    except (OSError, subprocess.SubprocessError, ValueError):
        return {'available': False}


def fixture_self_test():
    fixture = HttpFixture().start()
    try:
        request = urllib.request.Request(fixture.base + '/echo?marker=self-test', headers={'X-OWNED-Test': 'header-case'})
        with urllib.request.urlopen(request) as response:
            assert json.load(response)['marker'] == 'self-test'
        with urllib.request.urlopen(fixture.base + '/binary') as response:
            assert response.read() == fixture.binary
        assert fixture.rows[0]['path'] == '/echo'
        assert fixture.rows[0]['headers']['x-owned-test'] == 'header-case'
    finally:
        fixture.close()
    assert fixture.server.fileno() == -1 and not fixture.thread.is_alive()
    print('PASS owned loopback fixture startup, echo, binary and cleanup')


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--inside', action='store_true')
    parser.add_argument('--fixture-self-test', action='store_true')
    parser.add_argument('--media-download-only', action='store_true')
    parser.add_argument('--application', type=Path)
    parser.add_argument('--output', type=Path)
    args = parser.parse_args()
    if args.fixture_self_test:
        fixture_self_test()
        return 0
    if not args.application or not args.output:
        parser.error('--application and --output are required')
    application, output = args.application.resolve(), args.output.resolve()
    output.mkdir(parents=True, exist_ok=True)
    os.umask(0o077)
    if args.inside:
        return inside(application, output, args.media_download_only)
    with tempfile.TemporaryDirectory(prefix='opspier-http-ui-') as directory:
        root = Path(directory)
        for name in ['config', 'data', 'cache', 'run', 'Downloads']:
            (root / name).mkdir(mode=0o700)
        (root / 'config/user-dirs.dirs').write_text('XDG_DOWNLOAD_DIR="' + str(root / 'Downloads') + '"\n')
        env = {key: os.environ[key] for key in ['OPSPIER_XDOTOOL', 'OPSPIER_XVFB', 'OPSPIER_TAURI_DRIVER', 'OPSPIER_WEBKIT_DRIVER'] if key in os.environ}
        env.update(PATH='/usr/local/bin:/usr/bin:/bin', HOME=directory, DISPLAY=':196',
                   XDG_CONFIG_HOME=str(root / 'config'), XDG_DATA_HOME=str(root / 'data'),
                   XDG_CACHE_HOME=str(root / 'cache'), XDG_RUNTIME_DIR=str(root / 'run'),
                   LD_LIBRARY_PATH=os.environ.get('LD_LIBRARY_PATH', ''), LANG='C.UTF-8', LC_ALL='C.UTF-8',
                   TAURI_WEBVIEW_AUTOMATION='true', WEBKIT_DISABLE_COMPOSITING_MODE='1', GIO_USE_VFS='local',
                   NO_PROXY='127.0.0.1,localhost')
        run = subprocess.Popen(['dbus-run-session', '--', '/usr/bin/python3', str(Path(__file__).resolve()),
                                '--inside', '--application', str(application), '--output', str(output)] + (['--media-download-only'] if args.media_download_only else []), env=env, start_new_session=True)
        try:
            run.wait(timeout=600)
        except subprocess.TimeoutExpired:
            # Only this newly created runner group is signalled; the inner handler
            # reaches its normal owned-process cleanup before the final deadline.
            os.killpg(run.pid, signal.SIGTERM)
            try:
                run.wait(timeout=30)
            except subprocess.TimeoutExpired:
                os.killpg(run.pid, signal.SIGKILL)
                run.wait()
        own_mount = root / 'run/gvfs'
        if os.path.ismount(own_mount):
            subprocess.run(['fusermount3', '-u', str(own_mount)], check=True, timeout=5, capture_output=True)
    path = output / 'report.json'
    if path.exists():
        report = json.loads(path.read_text())
        report['cleanupEvidence']['privateDirectoryRemoved'] = not root.exists()
        path.write_text(json.dumps(report, ensure_ascii=False, indent=2) + '\n')
        return 0 if run.returncode == 0 and report['status'] == 'passed' and all(report['cleanupEvidence'].values()) else 1
    return 1


if __name__ == '__main__':
    raise SystemExit(main())
