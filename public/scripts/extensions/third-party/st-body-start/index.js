// No host imports: works with SillyTavern's standard chat and send-bar DOM.
(() => {
    'use strict';
    const buttonId = 'st-body-start-button';

    function currentBody(chat) {
        const viewport = chat.getBoundingClientRect();
        const top = Math.max(0, viewport.top + chat.clientTop);
        const bottom = Math.min(window.innerHeight, viewport.top + chat.clientTop + chat.clientHeight);
        if (bottom <= top) return null;
        // Use the upper reading area; ignore a sliver of the previous message.
        const readingLine = top + Math.min(64, (bottom - top) * 0.2);
        let selected = null;
        let bestDistance = Infinity;
        for (const body of chat.querySelectorAll('.mes:not(.smallSysMes) .mes_text')) {
            const rect = body.getBoundingClientRect();
            if (!body.getClientRects().length || rect.height <= 0 || rect.bottom <= top || rect.top >= bottom) continue;
            const distance = Math.max(rect.top - readingLine, readingLine - rect.bottom, 0);
            if (distance < bestDistance) {
                selected = body;
                bestDistance = distance;
            }
        }
        return selected;
    }

    function returnToStart() {
        const chat = document.getElementById('chat');
        if (!chat) return;
        const body = currentBody(chat);
        if (!body) return;
        const top = chat.scrollTop + body.getBoundingClientRect().top
            - chat.getBoundingClientRect().top - chat.clientTop - 12;
        chat.scrollTo({
            top: Math.max(0, top),
            behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth',
        });
    }

    function mount() {
        if (document.getElementById(buttonId)) return true;
        const sendBar = document.getElementById('rightSendForm');
        if (!sendBar) return false;
        const button = document.createElement('button');
        button.id = buttonId;
        button.type = 'button';
        button.title = '回到当前正在阅读的回复正文开头';
        button.setAttribute('aria-label', '回到正文开头');
        // Inline SVG keeps the icon independent of font/icon library versions.
        button.innerHTML = '<svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true" focusable="false"><path d="M5 4h14M12 20V8m-6 6 6-6 6 6" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>';
        // Do not move focus away from the draft on mouse/touch clicks.
        button.addEventListener('pointerdown', (event) => {
            if (event.button === 0) event.preventDefault();
        });
        button.addEventListener('click', returnToStart);
        // Place beside the right-side action icons, ahead of continue/send.
        const anchor = document.getElementById('mes_continue') || document.getElementById('send_but');
        sendBar.insertBefore(button, anchor?.parentElement === sendBar ? anchor : null);
        return true;
    }

    function initialize() {
        if (mount()) return;
        const observer = new MutationObserver(() => {
            if (mount()) observer.disconnect();
        });
        observer.observe(document.body, { childList: true, subtree: true });
    }
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', initialize, { once: true });
    } else {
        initialize();
    }
})();
