const mongoose = require('mongoose');

const providerSchema = new mongoose.Schema({
    name: { 
        type: String, 
        required: true, 
        unique: true,
        trim: true
    },
    adapterType: {
        type: String,
        enum: ['vtpass', 'vas2nets', 'universal'],
        default: 'vtpass'
    },
    baseUrl: { 
        type: String, 
        required: true 
    },
    apiKey: { 
        type: String, 
        required: true 
    },
    secretKey: { 
        type: String 
    },
    publicKey: { 
        type: String 
    },
    status: { 
        type: String, 
        enum: ['active', 'inactive', 'maintenance'], 
        default: 'active' 
    },
    balance: { 
        type: Number, 
        default: 0 
    },
    lastDiagnostic: require('../utils/integrationDiagnostic').diagnosticFields,
    lastBalanceCheck: { 
        type: Date 
    },
    routingVersion: {
        type: Number,
        min: 1,
        validate: {
            validator: Number.isSafeInteger,
            message: 'Provider routing version must be a positive integer'
        },
        default: 1
    },
    metadata: {
        type: mongoose.Schema.Types.Mixed,
        default: {}
    }
}, { timestamps: true });

module.exports = mongoose.model('Provider', providerSchema);
