const Provider = require('../models/Provider');
const ProviderOffer = require('../models/ProviderOffer');
const Transaction = require('../models/Transaction');
const providerService = require('../services/provider.service');
const { encryptSecret } = require('../utils/crypto');
const { connectionFailure } = require('../utils/providerConnection');
const { recordDiagnostic } = require('../utils/integrationDiagnostic');
const { providerBase, transportOptions } = require('../utils/outbound');
const {
    serializeProvider,
    validateMetadata,
    ALLOWED_METADATA_KEYS
} = require('../utils/providerSerializer');
const { logAction } = require('./auditController');
const broadbandReadiness = require('../services/broadbandReadiness.service');

function validateBaseUrl(url) {
    if (!url || typeof url !== 'string') throw new Error('Base URL is required');
    let parsed;
    try {
        parsed = new URL(url.trim());
    } catch (_) {
        throw new Error('Base URL must be a valid HTTP or HTTPS URL');
    }
    if (parsed.username || parsed.password) {
        throw new Error('Base URL must not contain embedded credentials');
    }
    providerBase(url.trim());
}

const getAllProviders = async (req, res) => {
    try {
        const providers = await Provider.find().sort({ name: 1 });
        const sanitized = providers.map(p => serializeProvider(p));
        res.json({ success: true, data: sanitized });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Could not load providers' });
    }
};

const createProvider = async (req, res) => {
    try {
        const { name, adapterType, baseUrl, apiKey, secretKey, publicKey, status, metadata } = req.body;
        
        if (!name || !baseUrl || !apiKey) {
            return res.status(400).json({ success: false, message: 'Missing required fields: name, baseUrl, apiKey' });
        }

        validateBaseUrl(baseUrl);

        const cleanMetadata = validateMetadata(metadata);

        // Encrypt sensitive credential fields before database persistence
        const encryptedApiKey = encryptSecret(apiKey.trim());
        const encryptedSecretKey = secretKey && secretKey.trim() !== '' ? encryptSecret(secretKey.trim()) : undefined;

        const provider = await Provider.create({
            name: name.trim(),
            adapterType: adapterType || 'vtpass',
            baseUrl: baseUrl.trim(),
            apiKey: encryptedApiKey,
            secretKey: encryptedSecretKey,
            publicKey: publicKey ? publicKey.trim() : undefined,
            status: status || 'active',
            metadata: cleanMetadata
        });

        // Audit Logging
        const adminId = req.user?._id || req.user?.id;
        const operatorName = req.user?.name || req.user?.email || 'Admin';
        await logAction(adminId, operatorName, 'PROVIDER_CREATED', `Provider: ${provider.name}`, {
            providerId: provider._id,
            name: provider.name,
            adapterType: provider.adapterType,
            status: provider.status
        }, 'success', req);

        res.status(201).json({ success: true, data: serializeProvider(provider) });
    } catch (error) {
        res.status(400).json({ success: false, message: 'Check provider name, endpoint, credentials and metadata' });
    }
};

const updateProvider = async (req, res) => {
    try {
        const { id } = req.params;
        const provider = await Provider.findById(id);
        if (!provider) return res.status(404).json({ success: false, message: 'Provider not found' });

        const { name, adapterType, baseUrl, apiKey, secretKey, publicKey, status, metadata } = req.body;

        let isCredentialRotated = false;
        let isStatusChanged = false;

        const routingConfigChanged = (
            (name && name.trim() !== provider.name)
            || (adapterType && adapterType !== provider.adapterType)
            || (baseUrl && baseUrl.trim() !== provider.baseUrl)
            || publicKey !== undefined
            || metadata !== undefined
            || (apiKey && typeof apiKey === 'string' && apiKey.trim() !== '')
            || (secretKey && typeof secretKey === 'string' && secretKey.trim() !== '')
        );
        if (routingConfigChanged || (status && status !== provider.status)) {
            await broadbandReadiness.assertProviderMutationSafe(provider._id);
        }
        if (routingConfigChanged) {
            const historicalPending = await Transaction.countDocuments({
                status: 'pending',
                isLoss: false,
                providerConfigSnapshot: { $exists: false },
                $or: [
                    { providerId: id },
                    { provider: provider.name },
                ],
            });
            if (historicalPending > 0) {
                return res.status(409).json({
                    success: false,
                    message: `Cannot change provider routing while ${historicalPending} historical transaction(s) remain unresolved.`
                });
            }
        }

        if (baseUrl) {
            validateBaseUrl(baseUrl);
            // Do not forward a saved merchant's credentials to a replacement origin.
            if (new URL(baseUrl).origin !== new URL(provider.baseUrl).origin &&
                (!apiKey?.trim() || (provider.secretKey && !secretKey?.trim()) || (provider.publicKey && !publicKey?.trim()))) {
                return res.status(409).json({ success: false, message: 'Supply credentials for the new provider origin.' });
            }
            provider.baseUrl = baseUrl.trim();
        }

        if (name) provider.name = name.trim();
        if (adapterType) provider.adapterType = adapterType;
        if (publicKey !== undefined) provider.publicKey = publicKey.trim();
        
        if (status && status !== provider.status) {
            provider.status = status;
            isStatusChanged = true;
        }

        if (metadata) {
            // Merge supported metadata so editing one field does not delete unrelated configuration.
            const currentMeta = provider.metadata instanceof Map ? Object.fromEntries(provider.metadata) : { ...provider.metadata };
            const metadataPatch = {};
            for (const [key, value] of Object.entries(metadata)) {
                if (!ALLOWED_METADATA_KEYS.has(key)) throw new Error(`Unsupported metadata key: '${key}'`);
                if (value === undefined || value === null || value === '') delete currentMeta[key];
                else metadataPatch[key] = value;
            }
            const merged = { ...currentMeta, ...metadataPatch };
            const knownMetadata = Object.fromEntries(
                Object.entries(merged).filter(([key]) => ALLOWED_METADATA_KEYS.has(key))
            );
            // Historic/private keys are never accepted from the client but must survive an unrelated edit.
            provider.metadata = { ...merged, ...validateMetadata(knownMetadata) };
            provider.markModified('metadata');
        }

        if (routingConfigChanged) {
            provider.routingVersion = Number(provider.routingVersion || 1) + 1;
        }

        // Encrypt and replace credentials ONLY if new non-empty values are supplied
        if (apiKey && typeof apiKey === 'string' && apiKey.trim() !== '') {
            provider.apiKey = encryptSecret(apiKey.trim());
            isCredentialRotated = true;
        }

        if (secretKey && typeof secretKey === 'string' && secretKey.trim() !== '') {
            provider.secretKey = encryptSecret(secretKey.trim());
            isCredentialRotated = true;
        }

        await provider.save();

        // Audit Logging
        const adminId = req.user?._id || req.user?.id;
        const operatorName = req.user?.name || req.user?.email || 'Admin';

        if (isCredentialRotated) {
            await logAction(adminId, operatorName, 'PROVIDER_CREDENTIAL_ROTATED', `Provider: ${provider.name}`, {
                providerId: provider._id,
                name: provider.name
            }, 'success', req);
        }

        if (isStatusChanged) {
            await logAction(adminId, operatorName, 'PROVIDER_STATUS_CHANGED', `Provider: ${provider.name}`, {
                providerId: provider._id,
                newStatus: provider.status
            }, 'success', req);
        }

        await logAction(adminId, operatorName, 'PROVIDER_UPDATED', `Provider: ${provider.name}`, {
            providerId: provider._id,
            name: provider.name,
            status: provider.status
        }, 'success', req);

        res.json({ success: true, data: serializeProvider(provider) });
    } catch (error) {
        res.status(400).json({ success: false, message: 'Check provider configuration and active routing dependencies' });
    }
};

const deleteProvider = async (req, res) => {
    try {
        const { id } = req.params;
        const provider = await Provider.findById(id);
        if (!provider) return res.status(404).json({ success: false, message: 'Provider not found' });

        // Check for existing ProviderOffer mappings to preserve referential integrity
        const activeOffersCount = await ProviderOffer.countDocuments({ providerId: id });
        if (activeOffersCount > 0) {
            return res.status(400).json({
                success: false,
                message: `Cannot delete provider '${provider.name}' because it has ${activeOffersCount} service offer mapping(s). Please remove or reassign those offers first.`
            });
        }

        const unresolvedTransactions = await Transaction.countDocuments({
            status: 'pending',
            isLoss: false,
            $or: [
                { providerId: id },
                { provider: provider.name },
            ],
        });
        if (unresolvedTransactions > 0) {
            return res.status(400).json({
                success: false,
                message: `Cannot delete provider '${provider.name}' because it has ${unresolvedTransactions} unresolved transaction(s).`
            });
        }

        await Provider.findByIdAndDelete(id);

        const adminId = req.user?._id || req.user?.id;
        const operatorName = req.user?.name || req.user?.email || 'Admin';
        await logAction(adminId, operatorName, 'PROVIDER_DELETED', `Provider: ${provider.name}`, {
            providerId: id,
            name: provider.name
        }, 'success', req);

        res.json({ success: true, message: 'Provider deleted successfully' });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Could not delete provider' });
    }
};

const getProviderBalance = async (req, res) => {
    try {
        const { id } = req.params;
        const provider = await Provider.findById(id);
        if (!provider) return res.status(404).json({ success: false, message: 'Provider not found' });

        const result = await providerService.refreshBalance(provider);
        const data = { ...serializeProvider(provider), balanceStatus: result.balanceStatus };
        res.status(result.success ? 200 : 400).json({ ...result, data });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Could not refresh provider balance' });
    }
};

/**
 * SuperAdmin-only connection test.
 * Safely tests provider connectivity without executing purchases or exposing credentials.
 */
const testProviderConnection = async (req, res) => {
    try {
        const { id } = req.params;
        const provider = await Provider.findById(id);
        if (!provider) return res.status(404).json({ success: false, message: 'Provider not found' });

        const respond = async result => {
            const lastDiagnostic = await recordDiagnostic(Provider, provider, result);
            if (!lastDiagnostic) return res.status(409).json({ success: false, message: 'Provider changed. Refresh and retry.' });
            return res.json({ ...result, lastDiagnostic });
        };
        const rawMeta = provider.metadata instanceof Map ? Object.fromEntries(provider.metadata) : (provider.metadata || {});
        const hasBalanceConfigured = provider.adapterType === 'vtpass' || provider.adapterType === 'vas2nets' || Boolean(rawMeta.balanceUrl);
        const mode = hasBalanceConfigured ? 'balance' : rawMeta.variationsUrl ? 'variations' : 'ping';

        let failure, adapter;
        try {
            adapter = await providerService.getAdapterInstance(provider.name, { providerId: id, allowInactive: true });
            if (mode === 'ping') {
                const axios = require('axios');
                const origin = providerBase(provider.baseUrl).origin;
                const ping = await axios.head(origin, { ...transportOptions(origin), timeout: 5000, validateStatus: () => true });
                failure = connectionFailure(adapter, ping, 'Reachability only; configure a balance or variations endpoint');
            } else {
                const result = mode === 'balance' ? await adapter.checkBalance() : await adapter.fetchVariations('test-ping');
                if (result.success && (mode !== 'balance' || Number.isFinite(result.balance))) {
                    const message = mode === 'balance'
                        ? `Connection successful (Vendor balance responded: ₦${Number(result.balance).toLocaleString()})`
                        : 'Connection successful (Service variations endpoint responded)';
                    const authenticated = mode === 'balance' && (provider.adapterType !== 'universal' || !!rawMeta.authHeaderName);
                    return respond({ success: true, mode, message, reachable: true, authenticated: authenticated || null, functional: true });
                }
                failure = connectionFailure(adapter, { status: result.upstreamStatus, message: result.message });
            }
        } catch (err) {
            failure = connectionFailure(adapter, err.response);
        }

        const prefix = failure.upstreamStatus ? `Upstream HTTP ${failure.upstreamStatus}: ` : '';
        await respond({ ...failure, mode, message: prefix + failure.message });
    } catch {
        res.status(500).json({ success: false, message: 'Could not initialise provider connection test' });
    }
};

module.exports = {
    getAllProviders,
    createProvider,
    updateProvider,
    deleteProvider,
    getProviderBalance,
    testProviderConnection
};
