// Provider errors can echo the request. Never forward Axios errors, headers,
// configuration, or a serialised response body to the admin client.
function safeMessage(value, adapter) {
    if (typeof value !== 'string' || value.length > 4096 || /[<>{}]/.test(value)) return '';

    let text = value;
    const credentials = [adapter.apiKey, adapter.secretKey, adapter.publicKey,
        adapter.auth?.username, adapter.auth?.password];
    for (const key of credentials.filter(key => typeof key === 'string' && key).sort((a, b) => b.length - a.length)) {
        text = text.replaceAll(encodeURIComponent(key), '[redacted]').replaceAll(key, '[redacted]');
    }
    return text.replace(/[\x00-\x1f\x7f]/g, ' ')
        .replace(/https?:\/\/\S+/gi, '[URL]')
        .replace(/\S+@\S+/g, '[email]')
        .replace(/\b(?:Bearer|Basic|Token)\s+\S+/gi, '[redacted]')
        .replace(/\b(?:authorization|(?:x-)?api[-_ ]?key|secret[-_ ]?key|public[-_ ]?key|password|token)\s*[:=]\s*\S+/gi, '[redacted]')
        .replace(/\s+/g, ' ').trim().slice(0, 240);
}

function connectionFailure(adapter, { status, data, message } = {}, fallback = 'Provider request failed') {
    const detail = [message, data?.data?.msg, data?.data?.msg?.message, data?.data?.message,
        data?.message, data?.msg, data?.error?.message, data?.error, data?.response_description, data?.detail]
        .find(value => typeof value === 'string' && value.trim());
    return {
        success: false,
        ...(Number.isInteger(status) && status >= 100 && status <= 599 ? { upstreamStatus: status } : {}),
        message: safeMessage(detail, adapter) || fallback
    };
}

module.exports = { connectionFailure };
