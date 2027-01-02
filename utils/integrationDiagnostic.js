'use strict';

// Connection probes are independent of balance measurements and merchant evidence.
const diagnosticFields = {
    checkedAt: Date,
    lastSuccessAt: Date,
    status: { type: String, enum: ['online', 'offline', 'unknown'] },
    environment: String,
    version: Number
};

function context(record) {
    return { environment: record.environment || 'provider',
        version: record.environment ? Number(record.virtualAccountMutationVersion || 0) : Number(record.routingVersion || 1) };
}

function diagnosticView(record) {
    const previous = record.lastDiagnostic;
    const { environment, version } = context(record);
    if (!previous?.checkedAt || previous.environment !== environment || previous.version !== version) return null;
    return {
        checkedAt: previous.checkedAt, lastSuccessAt: previous.lastSuccessAt || null,
        status: ['online', 'offline'].includes(previous.status) ? previous.status : 'unknown', freshness: 'stale'
    };
}

async function recordDiagnostic(Model, record, result) {
    const checkedAt = new Date();
    const lastDiagnostic = {
        ...context(record), checkedAt,
        status: result.success ? 'online' : result.mode === 'ping' && result.authenticated !== false ? 'unknown' : 'offline',
        lastSuccessAt: result.success ? checkedAt : diagnosticView(record)?.lastSuccessAt || null
    };
    // Never attach a stale result to a concurrently changed configuration, or
    // overwrite the outcome of another probe that finished first.
    const saved = await Model.updateOne({ _id: record._id, updatedAt: record.updatedAt ?? { $exists: false } },
        { $set: { lastDiagnostic } });
    if (saved.matchedCount !== 1) return null;
    record.lastDiagnostic = lastDiagnostic;
    return diagnosticView(record);
}

module.exports = { diagnosticFields, diagnosticView, recordDiagnostic };
