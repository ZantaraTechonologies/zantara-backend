'use strict';

const dns = require('node:dns');
const net = require('node:net');

const deployed = () => ['staging', 'production'].includes(String(process.env.NODE_ENV).trim().toLowerCase());
const blocked = new net.BlockList();
for (const [ip, prefix] of [
    ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
    ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
    ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
    ['203.0.113.0', 24], ['224.0.0.0', 3], ['168.63.129.16', 32]
]) blocked.addSubnet(ip, prefix);
const globalV6 = new net.BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');
for (const [ip, prefix] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]]) {
    blocked.addSubnet(ip, prefix, 'ipv6');
}

function publicAddress(address) {
    if (net.isIPv4(address)) return !blocked.check(address);
    return net.isIPv6(address) && globalV6.check(address, 'ipv6') && !blocked.check(address, 'ipv6');
}

function unsafe() {
    return Object.assign(new Error('Provider destination is not permitted'), { code: 'UNSAFE_PROVIDER_DESTINATION' });
}

// Resolve inside the socket lookup, returning only the addresses just checked.
// A preflight lookup followed by a second resolver call would permit rebinding.
function publicLookup(host, options, callback) {
    dns.lookup(host, { ...options, all: true }, (error, records) => {
        if (error) return callback(error);
        if (!records.length || records.some(record => !publicAddress(record.address))) return callback(unsafe());
        if (options.all) return callback(null, records);
        callback(null, records[0].address, records[0].family);
    });
}

function destination(value) {
    let url;
    try { url = new URL(value); } catch { throw unsafe(); }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash || /[\\\x00-\x20]/.test(value)) throw unsafe();
    if (deployed()) {
        const host = url.hostname.replace(/^\[|\]$|\.$/g, '');
        if (url.protocol !== 'https:' || (net.isIP(host) ? !publicAddress(host) :
            !host.includes('.') || /(?:^|\.)(?:localhost|local|internal|lan|home|corp|intranet|metadata|localdomain|home\.arpa)$/i.test(host))) throw unsafe();
    }
    return url;
}

function providerBase(value) {
    const url = destination(value);
    if (url.search || /[?#]/.test(value)) throw unsafe();
    return url;
}

function transportOptions(url, base) {
    const target = destination(url);
    if (base && target.origin !== providerBase(base).origin) throw unsafe();
    // Reject every redirect, including same-origin redirects to another operation.
    return { maxRedirects: 0, proxy: false, ...(deployed() ? { lookup: publicLookup } : {}) };
}

// Native adapters construct fixed request paths. Pin payment and VTPass hosts
// even if a database record or an archived snapshot supplies a different URL.
const origins = {
    paystack: ['https://api.paystack.co', 'https://api.paystack.com'],
    monnify: ['https://sandbox.monnify.com', 'https://api.monnify.com'],
    flutterwave: ['https://api.flutterwave.com'],
    vtpass: ['https://sandbox.vtpass.com', 'https://vtpass.com', 'https://www.vtpass.com']
};

function nativeClient(kind) {
    function options(url, config) {
        const parsed = destination(url);
        if (deployed() && origins[kind] && !origins[kind].includes(parsed.origin)) throw unsafe();
        return { timeout: 15000, ...config, ...transportOptions(url) };
    }
    return {
        get(url, config) { return require('axios').get(url, options(url, config)); },
        post(url, data, config) { return require('axios').post(url, data, options(url, config)); }
    };
}

module.exports = { deployed, destination, providerBase, transportOptions, nativeClient };
