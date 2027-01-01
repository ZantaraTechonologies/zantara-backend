// Only translate known reasons. An upstream may echo arbitrary request data.
function safeMessage(value) {
    if (typeof value !== 'string') return '';
    return ['Wallet unavailable', 'Unknown account', 'Access denied', 'Invalid credentials',
        'Provider returned a missing or invalid balance', 'Balance request rejected by provider']
        .find(reason => value.toLowerCase().startsWith(reason.toLowerCase()));
}

function parseBalance(value) {
    if (typeof value === 'number') return value;
    if (typeof value !== 'string' || !/^[+-]?(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d+)?$/.test(value.trim())) return NaN;
    return Number(value.replaceAll(',', ''));
}

function rejectedResponse({ status, data }) {
    return (status != null && (status < 200 || status >= 300)) || !data ||
        /^[45]\d\d$/.test(String(data.code)) || [data.status, data.success, data.requestSuccessful].some(value =>
            value === false || value === 0 || /^(?:false|failed|failure|error|denied|unauthorized|forbidden|rejected|[45]\d\d)$/i.test(String(value).trim()));
}

function connectionFailure(adapter, { status, data, message } = {}, fallback = 'Provider request failed') {
    const detail = [message, data?.data?.msg, data?.data?.msg?.message, data?.data?.message,
        data?.message, data?.msg, data?.error?.message, data?.error, data?.response_description, data?.detail]
        .find(value => typeof value === 'string' && value.trim());
    return {
        success: false,
        ...(Number.isInteger(status) && status >= 100 && status <= 599 ? { upstreamStatus: status } : {}),
        reachable: Number.isInteger(status) ? true : null,
        authenticated: [401, 403].includes(status) ? false : null,
        functional: false,
        message: [401, 403].includes(status) ? 'Authentication or access denied' : safeMessage(detail) || fallback
    };
}

module.exports = { connectionFailure, parseBalance, rejectedResponse };
