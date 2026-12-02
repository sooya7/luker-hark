/** Render metadata only; full captured bodies remain behind an explicit user action. */
export function inspectorPreviewNotice(detail, escapeHtml) {
    const metadata = detail?.inspectorDetails;
    if (!metadata?.fields) return '';
    const missing = metadata.missingFields ?? Object.entries(metadata.fields).filter(([, field]) => !field.available).map(([name]) => name);
    const message = missing.length
        ? `Full captured fields are unavailable: ${missing.join(', ')}. The summary can still be exported.`
        : 'Large captured fields are shown as summaries. Load full details when needed.';
    const id = encodeURIComponent(String(detail.id ?? ''));
    const load = metadata.mode === 'preview' && !missing.length
        ? `<button class="ri-load-full menu_button" data-id="${escapeHtml(detail.id)}">Load full details</button>` : '';
    const fields = Object.entries(metadata.fields).map(([name, field]) => `<li>${escapeHtml(name)}: ${escapeHtml(String(field.bytes ?? '?'))} bytes${field.sha256 ? `; SHA-256 ${escapeHtml(field.sha256)}` : ''}</li>`).join('');
    return `<div class="ri-detail-section ri-preview-notice">${escapeHtml(message)}<ul>${fields}</ul>${load}<a class="menu_button" href="/api/request-inspector/${id}/export?preview=1" download>Export summary</a></div>`;
}
