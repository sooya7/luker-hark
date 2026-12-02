import { DEFAULT_SETTINGS, RpmLimiter, createRetryFetch, mergeSettings } from './core.js';

const MODULE = 'autoRetry';
const LOG_LIMIT = 40;
const ENDPOINT_NAMES = { chat: 'Chat Completion', text: 'Text Completion', kobold: 'KoboldAI', novelai: 'NovelAI' };
const KIND_NAMES = { status: 'HTTP 错误', body: 'API 报错', content: '回复是报错文字', empty: '空回复', reasoning: '只有思维链', network: '网络错误', timeout: '超时' };

const ctx = SillyTavern.getContext();
const limiter = new RpmLimiter();
const log = [];
let settings = loadSettings();

function loadSettings() {
    const merged = mergeSettings(ctx.extensionSettings[MODULE]);
    ctx.extensionSettings[MODULE] = merged;
    return merged;
}

function save() {
    ctx.extensionSettings[MODULE] = settings;
    ctx.saveSettingsDebounced();
}

// ---------- 状态提示（单个可刷新的 toast） ----------

let statusToast = null;
let statusTimer = null;

function showStatus(title, render, untilTs) {
    clearStatus();
    const secondsLeft = () => Math.max(0, Math.ceil((untilTs - Date.now()) / 1000));
    // toastr 遇到空消息不会生成 .toast-message，所以首帧文字必须直接传进去
    statusToast = toastr.warning(render(secondsLeft()), title, {
        timeOut: 0,
        extendedTimeOut: 0,
        tapToDismiss: false,
        closeButton: false,
        preventDuplicates: false,
        escapeHtml: true,
    });
    const paint = () => {
        const left = secondsLeft();
        statusToast?.find('.toast-message').text(render(left));
        if (left <= 0) stopTimer();
    };
    statusTimer = setInterval(paint, 250);
}

function stopTimer() {
    if (statusTimer) clearInterval(statusTimer);
    statusTimer = null;
}

function clearStatus() {
    stopTimer();
    if (statusToast) toastr.clear(statusToast);
    statusToast = null;
}

// ---------- 日志 ----------

function addLog(type, text) {
    const time = new Date().toLocaleTimeString();
    log.unshift({ time, type, text });
    if (log.length > LOG_LIMIT) log.length = LOG_LIMIT;
    renderLog();
}

function renderLog() {
    const box = document.getElementById('auto_retry_log');
    if (!box) return;
    if (!log.length) {
        box.innerHTML = '<div class="auto-retry-log-empty">还没有记录</div>';
        return;
    }
    box.innerHTML = '';
    for (const row of log) {
        const div = document.createElement('div');
        div.className = `auto-retry-log-row is-${row.type}`;
        div.textContent = `${row.time}  ${row.text}`;
        box.appendChild(div);
    }
}

function shortMsg(message) {
    const m = String(message || '').replace(/\s+/g, ' ').trim();
    return m.length > 120 ? `${m.slice(0, 120)}…` : m;
}

function describe(failure) {
    const code = failure.status && (failure.kind === 'status' || failure.kind === 'content') ? ` ${failure.status}` : '';
    return `${KIND_NAMES[failure.kind] || failure.kind}${code}：${shortMsg(failure.message)}`;
}

// ---------- 接到 fetch 上 ----------

const hooks = {
    onRpmWait({ waitMs, rpm }) {
        const until = Date.now() + waitMs;
        showStatus('RPM 限流', left => `已达每分钟 ${rpm} 次上限，${left} 秒后发送`, until);
        addLog('wait', `RPM 已满（${rpm}/分），等待 ${Math.ceil(waitMs / 1000)} 秒`);
    },
    onAttempt() {
        updateRpmCounter();
    },
    onRetry({ attempt, maxAttempts, failure, delayMs, why }) {
        const until = Date.now() + delayMs;
        const detail = describe(failure);
        showStatus(`自动重试 ${attempt}/${maxAttempts - 1}`, left => `${detail}\n${left} 秒后重试（点停止可取消）`, until);
        addLog('retry', `第 ${attempt} 次失败 → ${Math.round(delayMs / 100) / 10}s 后重试（${why}）｜${detail}`);
    },
    onSuccess({ attempt, endpoint }) {
        clearStatus();
        if (attempt > 1) {
            toastr.success(`第 ${attempt} 次请求成功`, '自动重试', { timeOut: 2500 });
            addLog('ok', `${ENDPOINT_NAMES[endpoint]}：重试后成功（共 ${attempt} 次）`);
        }
        updateRpmCounter();
    },
    onGiveUp({ attempt, failure, reason }) {
        clearStatus();
        addLog('fail', `放弃（${reason}，共 ${attempt} 次）｜${describe(failure)}`);
        if (attempt > 1) toastr.error(`${reason}：${shortMsg(failure.message)}`, '自动重试失败', { timeOut: 6000 });
    },
};

// 非 Chat Completion 接口的请求体里没有生成类型，“只对正文生效”时靠这个标记判断现在是不是在生成正文
let mainGenerating = false;
ctx.eventSource.on(ctx.eventTypes.GENERATION_STARTED, (type, _params, dryRun) => {
    if (!dryRun && type !== 'quiet') mainGenerating = true;
});
ctx.eventSource.on(ctx.eventTypes.GENERATION_ENDED, () => { mainGenerating = false; });
ctx.eventSource.on(ctx.eventTypes.GENERATION_STOPPED, () => { mainGenerating = false; });

const nativeFetch = window.fetch.bind(window);
window.fetch = createRetryFetch(nativeFetch, { getSettings: () => settings, limiter, hooks, isMainActive: () => mainGenerating });

// 用户点停止时 ST 会中断请求，等待中的倒计时也要收掉
ctx.eventSource.on(ctx.eventTypes.GENERATION_STOPPED, clearStatus);

// ---------- 设置面板 ----------

function updateRpmCounter() {
    const el = document.getElementById('auto_retry_rpm_now');
    if (!el) return;
    const n = limiter.count();
    el.textContent = settings.rpm > 0 ? `最近 60 秒已发送 ${n} / ${settings.rpm}` : `最近 60 秒已发送 ${n}（不限速）`;
}

const html = `
<div id="auto_retry_settings" class="auto-retry">
  <div class="inline-drawer">
    <div class="inline-drawer-toggle inline-drawer-header">
      <b>自动重试 / RPM 限速</b>
      <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
    </div>
    <div class="inline-drawer-content">
      <label class="checkbox_label"><input type="checkbox" data-key="enabled"><span>启用</span></label>
      <label class="checkbox_label" title="正文 = 发送、重新生成、滑动、继续、代写。关闭后，其他拓展和脚本在后台发的生成请求也会被重试、限速并弹提示"><input type="checkbox" data-key="mainOnly"><span>只对正文生效（其他拓展 / 脚本的后台请求不管）</span></label>

      <div class="auto-retry-grid">
        <label>每分钟最多请求 (RPM)<input type="number" class="text_pole" min="0" step="1" data-key="rpm" data-num></label>
        <label>最多重试次数<input type="number" class="text_pole" min="0" max="50" step="1" data-key="maxRetries" data-num></label>
        <label>重试间隔（秒）<input type="number" class="text_pole" min="0" step="0.5" data-key="baseDelay" data-num></label>
        <label>间隔上限（秒）<input type="number" class="text_pole" min="0" step="1" data-key="maxDelay" data-num></label>
        <label title="流式：多久没收到第一个字就重来；非流式：整个请求的超时。0 表示关闭">超时（秒，0=关）<input type="number" class="text_pole" min="0" step="1" data-key="timeout" data-num></label>
      </div>
      <small class="auto-retry-hint">RPM 填 0 表示不限速；重试也会计入 RPM。</small>

      <label class="checkbox_label"><input type="checkbox" data-key="backoff"><span>指数退避（每次间隔翻倍）</span></label>
      <label class="checkbox_label"><input type="checkbox" data-key="respectRetryAfter"><span>服务端要求等待时按它说的等（Retry-After / retryDelay，最长 120 秒）</span></label>
      <label class="checkbox_label"><input type="checkbox" data-key="retryEmpty"><span>空回复也重试</span></label>
      <label class="checkbox_label" title="回复结束时只有思维链（reasoning / thinking，或正文开头的 &lt;think&gt; 块）而没有正文，也当失败重试。开启后流式回复会等正文出现才开始显示"><input type="checkbox" data-key="retryReasoningOnly"><span>只有思维链、没有正文也重试</span></label>
      <label class="checkbox_label"><input type="checkbox" data-key="retryNetwork"><span>网络断开 / 连不上也重试</span></label>
      <label class="checkbox_label" title="有些中转会把上游错误（如 429）当成正常回复返回，直接显示在聊天框里。开启后检查回复开头的文字"><input type="checkbox" data-key="contentCheck"><span>识别"显示在聊天框里的报错"（检查回复开头）</span></label>

      <label>哪些错误要重试
        <select class="text_pole" data-key="retryMode">
          <option value="all">除「不重试」名单外都重试</option>
          <option value="match">只重试命中下面状态码或关键词的</option>
        </select>
      </label>

      <div class="inline-drawer auto-retry-advanced">
        <div class="inline-drawer-toggle inline-drawer-header">
          <span>高级：状态码 / 关键词 / 接口</span>
          <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
        </div>
        <div class="inline-drawer-content">
          <small class="auto-retry-hint">判定顺序：不重试关键词 → 重试关键词 / 重试状态码 → 不重试状态码 → 上面的模式。关键词不分大小写，按行或逗号分隔。</small>
          <label>重试状态码<input type="text" class="text_pole" data-key="retryStatus"></label>
          <label>不重试状态码<input type="text" class="text_pole" data-key="skipStatus"></label>
          <label>重试关键词<textarea class="text_pole" rows="4" data-key="retryKeywords"></textarea></label>
          <label>不重试关键词<textarea class="text_pole" rows="4" data-key="skipKeywords"></textarea></label>
          <label title="每行一个正则（不分大小写），匹配回复开头的文字。命中就当作报错处理，文字里的 status 429 会按上面的状态码规则判断">回复内容报错特征（正则，每行一条）<textarea class="text_pole" rows="5" data-key="contentPatterns"></textarea></label>
          <label title="流式回复会先攒这么多字再放给 ST 显示，用来判断是不是报错文字">流式预读字数<input type="number" class="text_pole" min="10" step="10" data-key="peekChars" data-num></label>
          <div>作用于这些接口：</div>
          <div class="auto-retry-endpoints">
            ${Object.entries(ENDPOINT_NAMES).map(([k, n]) => `<label class="checkbox_label"><input type="checkbox" data-endpoint="${k}"><span>${n}</span></label>`).join('')}
          </div>
          <div class="menu_button auto-retry-reset">恢复默认设置</div>
        </div>
      </div>

      <div class="auto-retry-status">
        <span id="auto_retry_rpm_now"></span>
        <div class="menu_button auto-retry-clear-log">清空日志</div>
      </div>
      <div id="auto_retry_log" class="auto-retry-log"></div>
    </div>
  </div>
</div>`;

function fillForm(root) {
    root.querySelectorAll('[data-key]').forEach(el => {
        const v = settings[el.dataset.key];
        if (el.type === 'checkbox') el.checked = !!v;
        else el.value = v ?? '';
    });
    root.querySelectorAll('[data-endpoint]').forEach(el => {
        el.checked = !!settings.endpoints[el.dataset.endpoint];
    });
}

function mountSettings() {
    const host = document.getElementById('extensions_settings2') || document.getElementById('extensions_settings');
    if (!host) return;
    host.insertAdjacentHTML('beforeend', html);
    const root = document.getElementById('auto_retry_settings');
    fillForm(root);

    root.addEventListener('input', onChange);
    root.addEventListener('change', onChange);
    function onChange(e) {
        const el = e.target;
        if (el.dataset.endpoint) {
            settings.endpoints[el.dataset.endpoint] = el.checked;
        } else if (el.dataset.key) {
            const key = el.dataset.key;
            if (el.type === 'checkbox') settings[key] = el.checked;
            else if ('num' in el.dataset) {
                const n = Number(el.value);
                if (el.value === '' || !Number.isFinite(n) || n < 0) return;
                settings[key] = n;
            } else settings[key] = el.value;
        } else return;
        save();
        updateRpmCounter();
    }

    root.querySelector('.auto-retry-reset').addEventListener('click', () => {
        settings = mergeSettings(structuredClone(DEFAULT_SETTINGS));
        save();
        fillForm(root);
        updateRpmCounter();
        toastr.info('已恢复默认设置', '自动重试');
    });
    root.querySelector('.auto-retry-clear-log').addEventListener('click', () => {
        log.length = 0;
        renderLog();
    });

    renderLog();
    updateRpmCounter();
    setInterval(updateRpmCounter, 5000);
}

mountSettings();
console.log('[AutoRetry] loaded', settings);
