"""在真实 SillyTavern 页面里跑插件：需要先启动 mock-upstream.mjs(5055) 和测试用 ST(8123)。"""
import json
import sys
import time
import urllib.request

from playwright.sync_api import sync_playwright

ST = 'http://127.0.0.1:8123/'
MOCK = 'http://127.0.0.1:5055'
results = []


def mock_control(queue):
    req = urllib.request.Request(f'{MOCK}/control', data=json.dumps({'queue': queue}).encode(),
                                 headers={'Content-Type': 'application/json'})
    urllib.request.urlopen(req).read()


def mock_log():
    return json.load(urllib.request.urlopen(f'{MOCK}/log'))['log']


def check(name, ok, detail=''):
    results.append((name, ok))
    print(('PASS ' if ok else 'FAIL ') + name + (f'  | {detail}' if detail else ''), flush=True)


def set_plugin(page, **kw):
    page.evaluate('(kw) => Object.assign(SillyTavern.getContext().extensionSettings.autoRetry, kw)', kw)


def set_stream(page, on):
    page.evaluate("(on) => $('#stream_toggle').prop('checked', on).trigger('change')", on)


def send_and_wait(page, text, timeout=90):
    before = page.evaluate('SillyTavern.getContext().chat.length')
    page.fill('#send_textarea', text)
    page.click('#send_but')
    page.wait_for_function('() => $("#mes_stop").is(":visible")', timeout=10_000)
    page.wait_for_function('() => !$("#mes_stop").is(":visible")', timeout=timeout * 1000)
    time.sleep(0.5)
    chat = page.evaluate('SillyTavern.getContext().chat.map(m => ({user: m.is_user, mes: m.mes}))')
    added = chat[before:]
    ai = [m for m in added if not m['user']]
    return ai[-1]['mes'] if ai else None


def plugin_log(page):
    return page.inner_text('#auto_retry_log')


def main():
    with sync_playwright() as p:
        browser = p.chromium.launch()
        page = browser.new_page(viewport={'width': 1400, 'height': 900})
        errors = []
        page.on('pageerror', lambda e: errors.append(str(e)))
        page.on('console', lambda m: m.type == 'error' and errors.append(m.text))

        page.goto(ST)
        page.wait_for_selector('#auto_retry_settings', state='attached', timeout=60_000)
        check('插件已加载并挂上设置面板', True)
        # 首次启动的欢迎 / 用户名弹窗
        try:
            page.locator('.popup-button-ok:visible').first.click(timeout=8_000)
        except Exception:
            pass
        page.wait_for_function('() => SillyTavern.getContext().characters.length > 0', timeout=30_000)
        # 其它扩展（如 JS-Slash-Runner）可能在我们外面再包一层 fetch，这里只记录一下，功能以下面的实测为准
        print('INFO window.fetch.name =', page.evaluate('window.fetch.name'), flush=True)

        # 接到假上游
        page.evaluate("""() => {
            $('#main_api').val('openai').trigger('change');
            $('#chat_completion_source').val('custom').trigger('change');
            $('#custom_api_url_text').val('http://127.0.0.1:5055/v1').trigger('input');
            $('#custom_model_id').val('mock-model').trigger('input');
        }""")
        page.evaluate("$('#api_button_openai').trigger('click')")
        page.wait_for_function("() => SillyTavern.getContext().onlineStatus && SillyTavern.getContext().onlineStatus !== 'no_connection'", timeout=20_000)
        page.evaluate("$('.character_select').first().trigger('click')")
        page.wait_for_function('() => SillyTavern.getContext().chat.length >= 1', timeout=20_000)
        check('连上假上游并打开角色聊天', True)

        set_plugin(page, baseDelay=0.3, maxDelay=5, maxRetries=5, rpm=0, backoff=False)

        # 1. 非流式：429 → 中转正文报错 → 空回复 → 成功
        set_stream(page, False)
        mock_control(['429', 'text-429a', 'empty', 'ok'])
        reply = send_and_wait(page, '测试一：非流式')
        modes = [x['mode'] for x in mock_log()]
        check('非流式：429 / 正文报错 / 空回复都被重试，最终拿到第 4 次的回复',
              reply is not None and '第 4 次' in reply and modes == ['429', 'text-429a', 'empty', 'ok'], f'{modes} → {reply!r}')
        check('聊天框里没有出现报错文字', reply is not None and 'failed with status' not in reply)

        # 2. 流式：流内报错 → 中转正文报错(reset after 3s) → 成功
        set_stream(page, True)
        mock_control(['stream-error', 'text-429b', 'ok'])
        t0 = time.time()
        reply = send_and_wait(page, '测试二：流式')
        log = mock_log()
        gap = (log[2]['t'] - log[1]['t']) / 1000 if len(log) >= 3 else 0
        check('流式：流内报错 / 正文报错都被重试，最终拿到第 3 次的回复',
              reply is not None and '第 3 次' in reply and len(log) == 3, f'{[x["mode"] for x in log]} → {reply!r}')
        check('流式：按 "reset after 3s" 等了约 3 秒再重试', 2.8 <= gap <= 5, f'间隔 {gap:.2f}s')
        check('流式回复完整（逐字流式内容拼回原文）', reply == '这是第 3 次请求的回复（模式 ok）。', repr(reply))

        # 3. 401 不重试
        set_stream(page, False)
        mock_control(['401', 'ok'])
        send_and_wait(page, '测试三：401')
        check('401 / 无效 key 不重试（只发了 1 次）', len(mock_log()) == 1, str([x['mode'] for x in mock_log()]))

        # 4. 等待重试时点停止
        set_plugin(page, baseDelay=8)
        mock_control(['503', 'ok'])
        page.fill('#send_textarea', '测试四：停止')
        page.click('#send_but')
        page.wait_for_function('() => document.querySelector("#auto_retry_log").innerText.includes("后重试")', timeout=10_000)
        time.sleep(0.5)
        page.click('#mes_stop')
        time.sleep(9)
        check('等待重试时点停止：之后不再发请求', len(mock_log()) == 1, str([x['mode'] for x in mock_log()]))
        page.wait_for_function('() => !$("#mes_stop").is(":visible")', timeout=10_000)

        # 5. RPM = 2：第 3 次请求要等到第 1 次满 60 秒
        set_plugin(page, baseDelay=0.1, rpm=2)
        page.evaluate('() => new Promise(r => setTimeout(r, 0))')
        print('RPM 测试需要约 60 秒……', flush=True)
        mock_control(['503', '503', 'ok'])
        # 限流窗口里可能还有前面测试的记录，先等它清空
        page.wait_for_function('() => document.querySelector("#auto_retry_rpm_now").innerText.includes("已发送 0 /")', timeout=70_000, polling=1000)
        reply = send_and_wait(page, '测试五：RPM', timeout=120)
        log = mock_log()
        span = (log[2]['t'] - log[0]['t']) / 1000 if len(log) >= 3 else 0
        check('RPM=2：第 3 次请求在第 1 次之后 ≥60 秒才发出', len(log) == 3 and 59.5 <= span <= 66, f'间隔 {span:.1f}s')
        check('RPM 限流后请求照常成功', reply is not None and '第 3 次' in reply, repr(reply))
        check('日志记录了 RPM 等待', 'RPM 已满' in plugin_log(page))

        # 界面截图
        page.evaluate("() => { $('#extensions-settings-button .drawer-toggle').trigger('click'); }")
        time.sleep(1)
        page.evaluate("() => { const d = $('#auto_retry_settings > .inline-drawer > .inline-drawer-toggle'); d.trigger('click'); }")
        time.sleep(1)
        page.locator('#auto_retry_settings').screenshot(path='test/settings-panel.png')

        print('\n插件日志：\n' + plugin_log(page))
        real_errors = [e for e in errors if 'AutoRetry' in e or 'core.js' in e or 'st-auto-retry' in e]
        check('页面没有插件相关的报错', not real_errors, '; '.join(real_errors[:3]))
        browser.close()

    failed = [n for n, ok in results if not ok]
    print(f'\n{len(results) - len(failed)}/{len(results)} 通过')
    sys.exit(1 if failed else 0)


if __name__ == '__main__':
    main()
