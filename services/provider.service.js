const Provider = require('../models/Provider');
const Service = require('../models/Service');
const VTPassAdapter = require('../adapters/vtpass.adapter');
const Vas2NetsAdapter = require('../adapters/vas2nets.adapter');
const UniversalAdapter = require('../adapters/universal.adapter');

const { decryptSecretStrict, isEncrypted } = require('../utils/crypto');
const { assertFinancialOperationsAllowed } = require('../config/stagingFinance');
const { connectionFailure } = require('../utils/providerConnection');
const { deployed, providerBase } = require('../utils/outbound');

function providerCredential(value) {
    if (!value) return value;
    if (!isEncrypted(value) && !deployed()) return value;
    const decrypted = decryptSecretStrict(value);
    if (!decrypted?.trim()) throw new Error('Provider credential unavailable');
    return decrypted;
}

class ProviderService {
    constructor() {
        this.adapterClasses = {
            'vtpass': VTPassAdapter,
            'vas2nets': Vas2NetsAdapter,
            'universal': UniversalAdapter
        };
    }

    /**
     * Resolves and instantiates an adapter from the database configuration.
     * Decrypts credentials in memory immediately before adapter instantiation.
     * @param {string} providerName 
     */
    async getAdapterInstance(providerName, identity = {}) {
        if (!providerName || typeof providerName !== 'string' || !providerName.trim()) {
            throw new Error('Provider is required');
        }
        const name = providerName.trim().toLowerCase();
        const escapedName = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const configSnapshot = identity.configSnapshot?.toObject
            ? identity.configSnapshot.toObject()
            : identity.configSnapshot;
        const credentialSnapshot = identity.credentialSnapshot?.toObject
            ? identity.credentialSnapshot.toObject()
            : identity.credentialSnapshot;
        const snapshotComplete = Boolean(
            identity.adapterType
            && this.adapterClasses[identity.adapterType]
            && typeof configSnapshot?.baseUrl === 'string'
            && configSnapshot.baseUrl.trim()
            && typeof credentialSnapshot?.apiKey === 'string'
            && credentialSnapshot.apiKey.trim()
        );

        // Complete persisted identity is authoritative for historical recovery.
        // Incomplete/legacy records may use only the exact live provider identity.
        let providerConfig = null;
        if (!snapshotComplete) {
            providerConfig = identity.providerId
                ? await Provider.findById(identity.providerId)
                : await Provider.findOne({ name: { $regex: new RegExp(`^${escapedName}$`, 'i') } });
            if (!providerConfig) {
                throw new Error(`Provider configuration not found and persisted snapshot is incomplete for: ${providerName}`);
            }
            if (identity.adapterType && providerConfig.adapterType !== identity.adapterType) {
                throw new Error(`Provider configuration is incompatible with persisted adapter identity: ${providerName}`);
            }
            if (providerConfig.status !== 'active' && !identity.allowInactive) {
                throw new Error(`Provider is unavailable: ${providerName}`);
            }
        }

        const adapterType = identity.adapterType || providerConfig.adapterType;
        const AdapterClass = this.adapterClasses[adapterType];
        if (!AdapterClass) {
            throw new Error(`Unsupported provider adapter: ${adapterType}`);
        }

        const decryptedApiKey = providerCredential(credentialSnapshot?.apiKey ?? providerConfig?.apiKey);
        const decryptedSecretKey = providerCredential(credentialSnapshot?.secretKey ?? providerConfig?.secretKey);
        const baseUrl = configSnapshot?.baseUrl ?? providerConfig?.baseUrl;
        if (deployed()) {
            providerBase(baseUrl);
            if (!decryptedApiKey) throw new Error('Provider credential unavailable');
        }

        return new AdapterClass({
            baseUrl,
            apiKey: decryptedApiKey,
            secretKey: decryptedSecretKey,
            publicKey: configSnapshot && Object.prototype.hasOwnProperty.call(configSnapshot, 'publicKey')
                ? configSnapshot.publicKey
                : providerConfig?.publicKey,
            metadata: configSnapshot && Object.prototype.hasOwnProperty.call(configSnapshot, 'metadata')
                ? configSnapshot.metadata
                : providerConfig?.metadata
        });
    }

    async refreshBalance(provider) {
        if (!provider) return { success: false, balance: null, balanceStatus: 'unconfigured' };
        let failure;
        try {
            const adapter = await this.getAdapterInstance(provider.name, { providerId: provider._id });
            const result = await adapter.checkBalance();
            if (result.success && Number.isFinite(result.balance)) {
                const lastBalanceCheck = new Date();
                const stored = await Provider.updateOne({ _id: provider._id, updatedAt: provider.updatedAt },
                    { $set: { balance: result.balance, lastBalanceCheck } });
                if (stored.matchedCount !== 1) throw new Error('Provider changed');
                Object.assign(provider, { balance: result.balance, lastBalanceCheck });
                return { success: true, balance: result.balance, balanceStatus: 'fresh', lastBalanceCheck };
            }
            failure = connectionFailure(adapter, { status: result.upstreamStatus, message: result.message });
        } catch { failure = { success: false, message: 'Check provider credentials, routing and availability' }; }
        const stale = provider.lastBalanceCheck && Number.isFinite(provider.balance);
        return { ...failure, balance: stale ? provider.balance : null, balanceStatus: stale ? 'stale' : 'unavailable',
            lastBalanceCheck: provider.lastBalanceCheck || null };
    }

    async purchaseAirtime(data, providerName) {
        assertFinancialOperationsAllowed();
        const adapter = await this.getAdapterInstance(providerName);
        return adapter.purchaseAirtime(data);
    }

    async purchaseData(data, providerName) {
        assertFinancialOperationsAllowed();
        const adapter = await this.getAdapterInstance(providerName);
        return adapter.purchaseData(data);
    }

    async purchaseElectricity(data, providerName) {
        assertFinancialOperationsAllowed();
        const adapter = await this.getAdapterInstance(providerName);
        return adapter.purchaseElectricity(data);
    }

    async purchaseCable(data, providerName) {
        assertFinancialOperationsAllowed();
        const adapter = await this.getAdapterInstance(providerName);
        return adapter.purchaseCable(data);
    }

    async purchaseExamPin(data, providerName) {
        assertFinancialOperationsAllowed();
        const adapter = await this.getAdapterInstance(providerName);
        return adapter.purchaseExamPin(data);
    }

    async queryTransaction(refId, providerName, identity = {}) {
        assertFinancialOperationsAllowed();
        if (!providerName || typeof providerName !== 'string' || !providerName.trim()) {
            throw new Error('Provider is required for transaction requery');
        }
        const adapter = await this.getAdapterInstance(providerName.trim(), {
            ...identity,
            // Disabling new sales must not strand already-debited pending purchases.
            allowInactive: true,
        });
        return adapter.queryTransaction(refId);
    }

    async fetchVariations(serviceID, providerName) {
        const adapter = await this.getAdapterInstance(providerName);
        if (typeof adapter.fetchVariations === 'function') {
            return adapter.fetchVariations(serviceID);
        }
        return { success: false, message: 'Source variation fetching not supported for this adapter type' };
    }

    async verifyMerchant(data, providerName) {
        const adapter = await this.getAdapterInstance(providerName);
        if (typeof adapter.verifyMerchant === 'function') {
            return adapter.verifyMerchant(data);
        }
        return { success: false, message: 'Merchant verification not supported for this adapter type' };
    }

    /**
     * Synchronizes Cost Prices from a provider to the internal Service registry.
     * @param {string} providerName - Name of the provider (e.g. 'VTPass')
     * @param {string[]} serviceIDs - List of vendor service categories to sync (e.g. ['mtn-data', 'dstv'])
     */
    async syncProviderCosts(providerName, serviceIDs = []) {
        const adapter = await this.getAdapterInstance(providerName);
        if (typeof adapter.fetchVariations !== 'function') {
            return { success: false, message: 'Pricing sync not supported for this provider type' };
        }

        const results = { updated: 0, failed: 0, errors: [] };

        for (const serviceID of serviceIDs) {
            try {
                const res = await adapter.fetchVariations(serviceID);
                if (!res.success) {
                    results.failed++;
                    results.errors.push(`ID ${serviceID}: ${res.message}`);
                    continue;
                }

                // Batch update matching services
                for (const item of res.variations) {
                    const update = await Service.updateOne(
                        { 
                            provider: { $regex: new RegExp(`^${providerName}$`, 'i') }, 
                            providerCode: item.variationCode 
                        },
                        { $set: { costPrice: item.amount } }
                    );
                    if (update.modifiedCount > 0) results.updated++;
                }

            } catch (err) {
                results.failed++;
                results.errors.push(`ID ${serviceID} Exception: ${err.message}`);
            }
        }

        return { success: true, ...results };
    }

    /**
     * Discovers and imports NEW services from a provider catalog.
     * @param {string} providerName 
     * @param {string[]} serviceIDs 
     */
    async importProviderServices(providerName, serviceIDs = []) {
        const adapter = await this.getAdapterInstance(providerName);
        if (typeof adapter.fetchVariations !== 'function') {
            return { success: false, message: 'Auto-import not supported for this provider type' };
        }

        const vtpassRates = providerName.toLowerCase() === 'vtpass' ? require('../utils/vtpass_rates') : null;
        const results = { newlyCreated: 0, skipped: 0, errors: [] };

        for (const serviceID of serviceIDs) {
            try {
                const res = await adapter.fetchVariations(serviceID);
                if (!res.success) {
                    results.errors.push(`ID ${serviceID}: ${res.message}`);
                    continue;
                }

                // Determine category from serviceID
                let category = 'data'; 
                const sId = serviceID.toLowerCase();
                if (sId.includes('airtime')) category = 'airtime';
                else if (['dstv', 'gotv', 'startimes', 'showmax', 'smile-direct'].some(tv => sId.includes(tv))) category = 'tv';
                else if (sId.includes('electric')) category = 'electricity';
                else if (['waec', 'jamb', 'neco', 'nabteb'].some(edu => sId.includes(edu))) category = 'pin';

                for (const item of res.variations) {
                    // Calculate cost based on commission rates if available
                    let costPrice = item.amount;
                    if (vtpassRates) {
                        costPrice = vtpassRates.calculateCost(serviceID, item.amount);
                    }

                    // Try to update existing or create new (Upsert)
                    const updated = await Service.findOneAndUpdate(
                        { 
                            provider: { $regex: new RegExp(`^${providerName}$`, 'i') }, 
                            providerCode: item.variationCode 
                        },
                        { 
                            $set: {
                                name: item.name,
                                category: category, // Force re-categorization if wrong
                                costPrice: costPrice,
                                provider: providerName,
                                // Note: We DON'T overwrite 'price' or 'code' to preserve user custom settings
                            }
                        },
                        { upsert: false } // We'll handle creation separately to generate code
                    );

                    if (updated) {
                        results.skipped++;
                        continue;
                    }

                    // Create a clean internal code if it doesn't exist
                    const cleanCode = `${providerName}_${item.name}`.toUpperCase().replace(/[^A-Z0-9]/g, '_').replace(/_+/g, '_').substring(0, 50);

                    await Service.create({
                        name: item.name,
                        code: cleanCode,
                        category,
                        provider: providerName,
                        providerCode: item.variationCode,
                        costPrice: costPrice,
                        price: item.amount,
                        status: false 
                    });

                    results.newlyCreated++;
                }

            } catch (err) {
                results.errors.push(`ID ${serviceID} Exception: ${err.message}`);
            }
        }

        return { success: true, ...results };
    }

    /**
     * Crawls a full category and imports all variations for all services within it.
     */
    async importByCategory(providerName, categoryIdentifier) {
        console.log(`[IMPORT] Starting category discovery: ${categoryIdentifier} from ${providerName}`);
        const adapter = await this.getAdapterInstance(providerName);
        
        if (typeof adapter.fetchServicesInCategory !== 'function') {
            return { success: false, message: 'Category import not supported for this provider' };
        }

        try {
            const res = await adapter.fetchServicesInCategory(categoryIdentifier);
            
            // Extract IDs from vendor response
            const discoveredIDs = (res.content || [])
                .map(s => s.serviceID || s.identifier)
                .filter(id => id);

            // MASTER FALLBACK LIST (Ensures Sandbox doesn't hide production services)
            const MASTER_LIST = {
                'electricity-bill': [
                    'ikeja-electric', 'eko-electric', 'abuja-electric', 'kano-electric',
                    'portharcourt-electric', 'jos-electric', 'kaduna-electric', 'enugu-electric',
                    'benin-electric', 'aba-electric', 'yola-electric', 'ibadan-electric'
                ],
                'education': [
                    'waec', 'waec-registration', 'waec-registration-pin', 'jamb', 'jamb-pin'
                ],
                'tv-subscription': ['dstv', 'gotv', 'startimes', 'showmax', 'smile-direct'],
                'data': ['mtn-data', 'airtel-data', 'glo-data', 'glo-sme-data', 'etisalat-data']
            };

            // Merge discovered IDs with our master list for that category
            const fallbackIDs = MASTER_LIST[categoryIdentifier] || [];
            const finalIDs = [...new Set([...discoveredIDs, ...fallbackIDs])];

            console.log(`[IMPORT] Category ${categoryIdentifier}: Found ${discoveredIDs.length} via API, merged to ${finalIDs.length} total IDs`);

            // Re-use the existing bulk import logic
            return await this.importProviderServices(providerName, finalIDs);

        } catch (err) {
            console.error(`[IMPORT] Category Import Exception:`, err);
            return { success: false, message: err.message };
        }
    }
}

module.exports = new ProviderService();
