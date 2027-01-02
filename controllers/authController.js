const User = require('../models/User')
const Wallet = require('../models/Wallet')
const mongoose = require('mongoose')
const bcrypt = require('bcryptjs')
const crypto = require('crypto')
const { sendToken, clearAuthCookie } = require('../utils/authUtils')
const { TOKEN_PURPOSES, authVersionFilter, verifyPurposeToken } = require('../utils/authTokens')
const passwordResetService = require('../services/passwordReset.service')
const phoneVerificationService = require('../services/phoneVerification.service')
const emailVerificationService = require('../services/emailVerification.service')
const { sendEmail } = require('../utils/mailer')
const { sendSMS } = require('../utils/sms')
const notificationService = require('../services/notification.service')
const ActivityLog = require('../models/ActivityLog')
const LegalAcceptance = require('../models/LegalAcceptance')
const legalService = require('../services/legalDocument.service')
const { maskSecret } = require('../utils/logSanitizer')
const { serializeUserProfile } = require('../utils/virtualAccountSerializer')
const onboardingService = require('../services/onboarding.service')
const { phoneIdentityCandidates, validateCustomerProfile } = require('../utils/customerProfile')

const PASSWORD_RESET_RESPONSE = Object.freeze({
    success: true,
    message: 'If an account matches those details, password reset instructions will be sent.'
});

const logSecurityEvent = async event => {
    try {
        await ActivityLog.create(event);
    } catch (error) {
        console.error(`[Security Audit] ${event.action} log failed:`, error.message);
    }
};

const register = async (req, res) => {
    let { name, email, phone, password, referrerCode, referralCode } = req.body
    const passwordConfirmation = req.body.confirmPassword ?? req.body.passwordConfirmation

    // Normalize referral code naming (Web vs Mobile mismatch)
    const activeReferrerCode = (referrerCode || referralCode || "").trim().toLowerCase();

    let registrationPolicy;
    try {
        registrationPolicy = await onboardingService.getRegistrationPolicy();
    } catch (_) {
        return res.status(503).json({
            success: false,
            code: 'ONBOARDING_CONFIGURATION_INVALID',
            message: 'Registration policy is temporarily unavailable.'
        });
    }

    // Email, Phone, Name, and Password are REQUIRED
    if (!name || !phone || !email || !password) {
        return res.status(400).json({ message: "Name, email, phone and password are required" });
    }
    if (typeof password !== 'string' || password.length < 8 || Buffer.byteLength(password) > 72) {
        return res.status(400).json({ message: 'Use at least 8 characters and at most 72 UTF-8 bytes.' });
    }

    if (passwordConfirmation !== undefined && passwordConfirmation !== password) {
        return res.status(400).json({
            success: false,
            code: 'PASSWORD_CONFIRMATION_MISMATCH',
            message: 'Password confirmation does not match'
        });
    }
    if (registrationPolicy.requiresPasswordConfirmation && passwordConfirmation === undefined) {
        return res.status(400).json({
            success: false,
            code: 'PASSWORD_CONFIRMATION_REQUIRED',
            message: 'Password confirmation is required'
        });
    }

    const profile = validateCustomerProfile({ name, email, phone });
    if (!profile.complete) {
        return res.status(400).json({
            success: false,
            code: 'CUSTOMER_PROFILE_INVALID',
            message: 'Name, email, or phone format is invalid',
            data: {
                missingFields: profile.missingFields,
                invalidFields: profile.invalidFields
            }
        });
    }
    ({ name, email, phone } = profile.normalized);

    // Phase 2: legal acceptance payload (array of {documentType, version, contentHash, channel})
    const legalPayload = req.body.legalAcceptances || req.body.legalAcceptance || [];

    try {
        const phoneExists = await checkPhone(phone)
        if (phoneExists) return res.status(409).json({ message: "Phone number already in use" })

        if (email) {
            const emailExists = await checkEmail(email)
            if (emailExists) return res.status(409).json({ message: "Email address already in use" })
        }

        const myReferralCode = await generateUniqueReferralCode()
        const hashed = await bcrypt.hash(password, 12)

        let referredBy = undefined;
        if (activeReferrerCode) {
            const referrer = await User.findOne({ myReferralCode: activeReferrerCode });
            if (referrer) {
                // Prevent self-referral (Check if referrer belongs to this registration phone/email)
                let referrerPhones = [];
                try { referrerPhones = referrer.phone ? phoneIdentityCandidates(referrer.phone) : []; } catch (_) {}
                if (referrerPhones.includes(phone) || (email && referrer.email === email.trim().toLowerCase())) {
                    console.log('[Registration] Self-referral attempt blocked');
                } else {
                    referredBy = referrer._id;
                }
            }
        }

        const userData = {
            name,
            phone,
            password: hashed,
            referrerCode: activeReferrerCode || undefined,
            referredBy,
            myReferralCode,
            role: 'user', // Never accept a role from a self-service registration
            roles: ['user'],
            isPhoneVerified: false,
            isEmailVerified: false,
            status: true,
            ...registrationPolicy.fields
        };

        if (email && email.trim()) {
            userData.email = email.trim().toLowerCase();
        }

        // ── Phase 2: server-side legal acceptance validation ────────────────────
        // Validates version + contentHash against the then-current published docs;
        // returns normalized rows with server-derived documentId + acceptanceType.
        const acceptanceRows = await legalService.validateSignupAcceptances(legalPayload);

        // ── Atomic: user + wallet + required acceptances ────────────────────────
        // Transaction commits ONLY after all three collections are written.
        // External calls (Monnify, notifications) run AFTER commit.
        const session = await mongoose.startSession();
        let user;
        try {
            session.startTransaction();
            user = (await User.create([userData], { session }))[0];

            await LegalAcceptance.insertMany(acceptanceRows.map(r => ({
                userId: user._id,
                documentId: r.documentId,
                documentType: r.documentType,
                version: r.version,
                channel: r.channel,
                acceptanceType: r.acceptanceType,
                contentHash: r.contentHash
            })), { session });

            await Wallet.create([{ userId: user._id }], { session });
            await session.commitTransaction();
        } catch (txErr) {
            try { await session.abortTransaction(); } catch (_) {}
            throw txErr;
        } finally {
            session.endSession();
        }

        // ── Post-commit side effects (deliberately outside transaction) ─────────

        // Notify Referrer
        if (referredBy) {
            await notificationService.sendInApp(referredBy, {
                title: 'New Network Member!',
                message: `${user.name || user.phone} has joined your network using your referral link.`,
                type: 'referral'
            }).catch(error => console.error('[Registration] Referrer notification failed:', error.message));
        }

        await ActivityLog.create({
            userId: user._id,
            action: 'REGISTER',
            ipAddress: req.ip,
            device: req.headers['user-agent']
        }).catch(error => console.error('[Registration] Activity log failed:', error.message))

        console.log('[Registration] Registration completed');
        user.lastLogin = new Date();
        await user.save().catch(error => console.error('[Registration] lastLogin update failed:', error.message));
        const onboarding = await onboardingService.getStateForResponse({ userId: user._id })
        sendToken(user, res, 200, '7d', { onboarding })
    } catch (error) {
        console.error('[Registration] Registration failed:', error.code || error.name || 'UNKNOWN');

        // Phase 2: legal-service validation errors (httpError shape)
        if (error.status && error.code) {
            return res.status(error.status).json({
                success: false,
                code: error.code,
                message: error.message,
                ...(error.details ? { data: error.details } : {})
            });
        }

        // Handle MongoDB Duplicate Key Errors (E11000)
        if (error.code === 11000) {
            const field = Object.keys(error.keyPattern)[0];
            const message = field === 'phone'
                ? "This phone number is already registered."
                : field === 'email'
                    ? "This email address is already in use."
                    : "A user with these details already exists.";

            return res.status(409).json({
                success: false,
                message: message
            });
        }

        res.status(500).json({
            success: false,
            message: "Registration failed. Please try again later."
        })
    }
}

const verifyEmail = async (req, res) => {
    try {
        const decoded = verifyPurposeToken(req.params.token, TOKEN_PURPOSES.EMAIL_VERIFICATION);
        const user = await User.findOneAndUpdate(
            { _id: decoded.sub, email: decoded.email, status: true },
            { $set: { isEmailVerified: true } },
            { new: true }
        );
        if (!user) return res.status(400).json({ message: 'Invalid or expired verification link' });

        await logSecurityEvent({
            userId: user._id,
            action: 'VERIFY_EMAIL',
            ipAddress: req.ip,
            device: req.headers['user-agent']
        });
        const onboarding = await onboardingService.getStateForResponse({ userId: user._id });
        res.json({ message: 'Email verified successfully', onboarding })
    } catch (err) {
        res.status(400).json({ message: 'Invalid or expired verification link' })
    }
}

const login = async (req, res) => {
    let { identifier, email, phone, password, rememberMe } = req.body // Support 'identifier' or specific fields

    const suppliedId = identifier || email || phone;
    const loginId = typeof suppliedId === 'string' ? suppliedId.trim().toLowerCase() : '';

    if (!loginId || loginId.length > 254 || typeof password !== 'string' || !password) {
        return res.status(400).json({ message: 'Login ID and password are required' })
    }

    try {
        // Search by email OR phone
        let phoneCandidates = [loginId];
        try { phoneCandidates = phoneIdentityCandidates(loginId); } catch (_) {}
        const user = await User.findOne({
            $or: [{ email: loginId }, { phone: { $in: phoneCandidates } }]
        }).select('+password')

        if (!user) return res.status(400).json({ message: 'Invalid credentials' })

        const match = await bcrypt.compare(password, user.password)
        if (!match) return res.status(400).json({ message: 'Invalid credentials' })

        // Enforce account status (CRIT 2): disabled accounts cannot log in.
        if (!user.status) {
            return res.status(401).json({ message: 'Account is disabled' });
        }

        await ActivityLog.create({ userId: user._id, action: 'LOGIN', ipAddress: req.ip, device: req.headers['user-agent'] })

        user.lastLogin = new Date();
        await user.save();

        const onboarding = await onboardingService.getStateForResponse({ userId: user._id })

        // Security notification for new login
        await notificationService.sendInApp(user._id, {
            title: 'Security Alert: New Login',
            message: `A login was detected on your account from ${req.headers['user-agent']?.split(' ')[0] || 'Unknown Device'} (${req.ip}). If this wasn't you, secure your account immediately.`,
            type: 'security'
        });

        sendToken(user, res, 200, rememberMe === true ? '30d' : '7d', { onboarding })
    } catch (error) {
        res.status(500).json({ message: 'Internal server error' })
    }
}

const profile = async (req, res) => {
    const user = await User.findById(req.user.id).select('-password')
    const onboarding = await onboardingService.getStateForResponse({ userId: req.user.id })
    res.json({ ...serializeUserProfile(user), onboarding })
}

const checkPhone = async (phone) => {
    if (!phone) return false

    const existingUserPhone = await User.findOne({ phone: { $in: phoneIdentityCandidates(phone) } })
    return !!existingUserPhone
}

const checkEmail = async (email) => {
    if (!email) return false

    const existingUserEmail = await User.findOne({ email })
    if (existingUserEmail) {
        return !!existingUserEmail
    }
}

const generateUniqueReferralCode = async () => {
    let code
    let isUnique = false

    while (!isUnique) {
        code = crypto.randomBytes(4).toString('hex') // e.g., 'a9f1d3c2'
        const existing = await User.findOne({ myReferralCode: code })
        if (!existing) isUnique = true
    }

    return code
}

// Only non-privileged, self-editable profile fields may be written by a user
// updating their own account. Privileged fields (role, roles, accountType,
// status, permissions, isShareholder, ...) are deliberately excluded.
const SELF_EDITABLE_FIELDS = ['name', 'email', 'phone'];

const updateUser = async (req, res) => {
    try {
        const { id } = req.params

        // Only allow if logged-in user matches the ID in the param
        if (req.user.id !== id) {
            return res.status(403).json({ message: "Unauthorized to update this user." })
        }

        const body = req.body || {}

        // Explicit allowlist: copy only approved self-editable fields.
        const updateFields = {}
        for (const field of SELF_EDITABLE_FIELDS) {
            if (body[field]) updateFields[field] = body[field]
        }

        if (updateFields.phone) updateFields.phone = updateFields.phone.trim()
        if (updateFields.email) updateFields.email = updateFields.email.trim().toLowerCase()

        // Track any privileged/unknown fields the client attempted to set.
        const blockedFields = Object.keys(body).filter(key => !SELF_EDITABLE_FIELDS.includes(key))

        const currentUser = await User.findById(id).select('name phone email onboardingPolicyVersion')
        if (!currentUser) {
            return res.status(404).json({ message: "User not found." })
        }

        const profile = validateCustomerProfile({
            name: updateFields.name ?? currentUser.name,
            email: updateFields.email ?? currentUser.email,
            phone: updateFields.phone ?? currentUser.phone
        })
        if (await onboardingService.requiresProfileValidation(currentUser) && !profile.complete) {
            return res.status(400).json({
                success: false,
                code: 'CUSTOMER_PROFILE_INVALID',
                message: 'Name, email, or phone format is invalid',
                data: {
                    missingFields: profile.missingFields,
                    invalidFields: profile.invalidFields
                }
            })
        }
        for (const field of Object.keys(updateFields)) updateFields[field] = profile.normalized[field]

        if (updateFields.phone !== undefined) {
            const duplicatePhone = await User.findOne({
                _id: { $ne: id },
                phone: { $in: phoneIdentityCandidates(updateFields.phone) }
            }).select('_id')
            if (duplicatePhone) {
                return res.status(409).json({ message: "This phone number is already in use." })
            }
        }

        const phoneIncluded = updateFields.phone !== undefined
        let currentPhone = String(currentUser.phone || '').trim()
        try { currentPhone = phoneIdentityCandidates(currentPhone)[0] } catch (_) {}
        const phoneChanged = phoneIncluded && updateFields.phone !== currentPhone
        const emailIncluded = updateFields.email !== undefined
        const emailChanged = emailIncluded &&
            updateFields.email !== String(currentUser.email || '').trim().toLowerCase()

        const profileUpdate = phoneChanged || emailChanged
            ? {
                $set: {
                    ...updateFields,
                    ...(phoneChanged ? { isPhoneVerified: false } : {}),
                    ...(emailChanged ? { isEmailVerified: false } : {})
                },
                $unset: {
                    ...passwordResetService.clearReset,
                    ...(phoneChanged ? {
                        phoneVerificationChallengeId: 1,
                        phoneVerificationOtpDigest: 1,
                        phoneVerificationPhone: 1,
                        phoneVerificationExpiresAt: 1,
                        phoneVerificationAttempts: 1,
                        phoneVerificationRequestedAt: 1,
                        otp: 1,
                        otpExpires: 1
                    } : {}),
                    ...(emailChanged ? {
                        emailVerificationChallengeId: 1,
                        emailVerificationOtpDigest: 1,
                        emailVerificationEmail: 1,
                        emailVerificationExpiresAt: 1,
                        emailVerificationAttempts: 1,
                        emailVerificationRequestedAt: 1,
                        emailOtp: 1,
                        emailOtpEmail: 1,
                        emailOtpExpires: 1,
                        emailOtpAttempts: 1,
                        emailOtpRequestedAt: 1
                    } : {})
                }
            }
            : updateFields

        const updateFilter = {
            _id: id,
            ...(phoneIncluded ? { phone: currentUser.phone } : {}),
            ...(emailIncluded ? { email: currentUser.email } : {})
        }
        const updatedUser = await User.findOneAndUpdate(
            updateFilter,
            profileUpdate,
            { new: true, runValidators: true }
        );

        if (!updatedUser) {
            return res.status(phoneIncluded || emailIncluded ? 409 : 404).json({
                message: phoneIncluded || emailIncluded ? "Profile changed concurrently. Please try again." : "User not found."
            })
        }

        await ActivityLog.create({
            userId: req.user.id,
            action: 'UPDATE_PROFILE',
            ipAddress: req.ip,
            device: req.headers['user-agent'],
            details: {
                targetUserId: id,
                updates: Object.keys(updateFields),
                ...(blockedFields.length ? { blockedFields } : {})
            }
        })

        const onboarding = await onboardingService.getStateForResponse({ userId: updatedUser._id })
        sendToken(updatedUser, res, 200, '7d', { onboarding })
    } catch (error) {
        if (error.code === 11000) {
            return res.status(409).json({ message: "This phone number or email address is already in use." })
        }
        res.status(500).json({ message: "Server error.", error: error.message })
    }
}

const forgotPassword = async (req, res) => {
    const genericResetResponse = PASSWORD_RESET_RESPONSE;
    try {
        const { phone, email } = req.body || {};
        const identifier = email ?? phone;
        if (typeof identifier !== 'string' || (email != null) !== identifier.includes('@') || (phone != null && email != null)) return res.json(genericResetResponse);
        const challenge = await passwordResetService.issueResetChallenge(identifier);
        if (!challenge) return res.json(genericResetResponse);

        const { user, otp } = challenge;
        const deliveries = [];
        if (email == null && user.isPhoneVerified) {
            deliveries.push(sendSMS(user.phone, `Your Zantara password reset code is: ${otp}. Valid for 10 minutes.`, 'password_reset'));
        } else if (email != null && user.isEmailVerified && user.email === email.trim().toLowerCase()) {
            const html = `
                <div style="font-family: Arial, sans-serif; padding: 20px; color: #333;">
                    <h2>Password Reset Request</h2>
                    <p>We received a request to reset your password. Your verification code is:</p>
                    <h1 style="color: #136A63; letter-spacing: 5px;">${otp}</h1>
                    <p>This code is valid for 10 minutes. If you did not request this, please ignore this email.</p>
                    <br />
                    <p>Regards,<br>The Zantara Team</p>
                </div>
            `;
            deliveries.push(sendEmail(user.email, 'Your Zantara Password Reset Code', html, 'password_reset'));
        }

        Promise.allSettled(deliveries).then(deliveryResults => {
            if (deliveryResults.some(result => result.status === 'rejected' ||
                result.value === null || result.value?.success === false)) {
                console.error('[Password Reset] One or more delivery channels failed');
            }
        });
        logSecurityEvent({
            userId: user._id,
            action: 'PASSWORD_RESET_REQUESTED',
            ipAddress: req.ip,
            device: req.headers['user-agent']
        });
        res.json(genericResetResponse);
    } catch (error) {
        console.error('[Password Reset] Request processing failed');
        res.json(genericResetResponse);
    }
}

const verifyResetOTP = async (req, res) => {
    try {
        const { email, phone, otp } = req.body || {};
        const { resetToken } = await passwordResetService.verifyResetChallenge(email ?? phone, otp);
        res.set?.('Cache-Control', 'no-store');
        res.json({ success: true, token: resetToken, message: 'Reset code verified' });
    } catch (error) {
        if (!error.statusCode) return res.status(503).json({ message: 'Verification is temporarily unavailable.' });
        res.status(400).json({ message: 'Invalid or expired reset code' });
    }
}

const resetPassword = async (req, res) => {
    try {
        const { password, token } = req.body || {};
        const user = await passwordResetService.completePasswordReset(req.params.token ?? token, password);
        await logSecurityEvent({
            userId: user._id,
            action: 'PASSWORD_RESET_COMPLETED',
            ipAddress: req.ip,
            device: req.headers['user-agent']
        });
        await notificationService.sendInApp(user._id, {
            title: 'Password Restored',
            message: 'Your Zantara account password has been successfully reset.',
            type: 'security'
        }).catch(() => console.error('[Password Reset] Notification failed'));

        res.json({
            success: true,
            message: 'Password reset successful. Please sign in with your new password.',
            reauthenticationRequired: true
        });
    } catch (err) {
        if (!err.statusCode) return res.status(503).json({ message: 'Password reset is temporarily unavailable.' });
        res.status(err.statusCode).json({ code: err.code, message: err.message });
    }
}

const logout = (req, res) => {
    clearAuthCookie(res)
    return res.json({ ok: true })
};

const sendOTP = async (req, res) => {
    let challenge
    try {
        challenge = await phoneVerificationService.issuePhoneVerificationChallenge(req.user.id)
        const purpose = req.body?.purpose
        const validPurposes = ['phone_verification', 'change_pin', 'change_password']
        const activityType = validPurposes.includes(purpose) ? purpose : 'phone_verification'
        const delivery = await sendSMS(
            challenge.user.phone,
            `Your Zantara phone verification code is: ${challenge.otp}. Valid for 10 minutes.`,
            activityType
        )

        if (!delivery?.success || delivery.delivered === false) {
            await phoneVerificationService.invalidatePhoneVerificationChallenge(
                req.user.id,
                challenge.challengeId,
                challenge.user.phone
            )
            return res.status(502).json({ message: 'Unable to deliver verification code' })
        }

        res.json({ success: true, message: 'OTP sent successfully' });
    } catch (error) {
        if (challenge) {
            await phoneVerificationService.invalidatePhoneVerificationChallenge(
                req.user.id,
                challenge.challengeId,
                challenge.user.phone
            ).catch(() => {})
        }
        res.status(error.statusCode || 500).json({
            message: error.statusCode ? error.message : 'Error sending OTP'
        });
    }
};

const changePassword = async (req, res) => {
    try {
        const { newPassword, oldPassword } = req.body;
        const currentPassword = req.body.currentPassword || oldPassword;
        const userId = req.user.id;

        if (!currentPassword) {
            return res.status(400).json({ message: "Current password is required." });
        }
        if (!newPassword) {
            return res.status(400).json({ message: "New password is required." });
        }
        if (typeof newPassword !== 'string' || newPassword.length < 8 || Buffer.byteLength(newPassword) > 72) {
            return res.status(400).json({ message: 'Use at least 8 characters and at most 72 UTF-8 bytes.' });
        }

        // Fetch user with password and history
        const user = await User.findById(userId).select('+password +passwordHistory authVersion');
        if (!user) return res.status(404).json({ message: "User not found." });

        const currentPasswordMatches = await bcrypt.compare(currentPassword, user.password);
        if (!currentPasswordMatches) {
            return res.status(400).json({ message: "Current password is incorrect." });
        }

        // Check if new password matches current password
        if (user.password) {
            const isMatch = await bcrypt.compare(newPassword, user.password);
            if (isMatch) {
                return res.status(400).json({ message: "New password cannot be the same as your current password." });
            }
        }

        // Check against password history (last 5)
        if (user.passwordHistory && user.passwordHistory.length > 0) {
            for (const oldHashedPassword of user.passwordHistory) {
                const isMatch = await bcrypt.compare(newPassword, oldHashedPassword);
                if (isMatch) {
                    return res.status(400).json({ message: "You cannot reuse any of your last 5 passwords." });
                }
            }
        }

        // Prepare new history
        let newHistory = user.passwordHistory || [];
        if (user.password) {
            newHistory.unshift(user.password);
            if (newHistory.length > 5) {
                newHistory = newHistory.slice(0, 5);
            }
        }

        const hashed = await bcrypt.hash(newPassword, 12);
        const currentAuthVersion = Number.isSafeInteger(user.authVersion) ? user.authVersion : 0;
        const updated = await User.findOneAndUpdate(
            {
                _id: userId,
                status: true,
                password: user.password,
                ...authVersionFilter(currentAuthVersion)
            },
            {
                $set: { password: hashed, passwordHistory: newHistory },
                $unset: { ...passwordResetService.clearReset },
                $inc: { authVersion: 1 }
            },
            { new: true }
        );
        if (!updated) {
            return res.status(409).json({ message: 'Password changed concurrently. Please sign in and try again.' });
        }

        await ActivityLog.create({ 
            userId, 
            action: 'CHANGE_PASSWORD', 
            ipAddress: req.ip, 
            device: req.headers['user-agent'] 
        });

        res.json({
            success: true,
            message: "Password updated successfully. Please sign in again.",
            reauthenticationRequired: true
        });
 
        // Notify User
        await notificationService.sendInApp(userId, {
            title: 'Security Alert: Password Changed',
            message: 'Your account password was recently changed. If this wasn\'t you, please contact support immediately.',
            type: 'security'
        });
    } catch (error) {
        res.status(500).json({ message: "Error updating password.", error: error.message });
    }
};

const verifyOTP = async (req, res) => {
    try {
        const { otp } = req.body;
        if (!otp) return res.status(400).json({ message: 'OTP is required' });

        const verifiedUser = await phoneVerificationService.verifyPhoneVerificationChallenge(req.user.id, String(otp));
        const onboarding = await onboardingService.getStateForResponse({ userId: verifiedUser._id });

        res.json({
            success: true,
            message: 'Phone verified successfully',
            user: {
                id: String(verifiedUser._id),
                phone: verifiedUser.phone,
                isPhoneVerified: verifiedUser.isPhoneVerified === true
            },
            onboarding
        });
    } catch (error) {
        res.status(error.statusCode || 500).json({
            message: error.statusCode ? 'Invalid or expired OTP' : 'Error verifying OTP'
        });
    }
};

const sendEmailOTP = async (req, res) => {
    let challenge;
    try {
        challenge = await emailVerificationService.issueEmailVerificationChallenge(req.user.id);
        const { user, otp: emailOtp } = challenge;

        const html = `
            <div style="font-family: Arial, sans-serif; padding: 20px; color: #333;">
                <h2>Confirm Your Email</h2>
                <p>Hello ${user.name || 'User'},</p>
                <p>Your Zantara verification code is:</p>
                <h1 style="color: #136A63; letter-spacing: 5px;">${emailOtp}</h1>
                <p>This code is valid for 10 minutes. Please do not share this code with anyone.</p>
                <br />
                <p>Regards,<br>The Zantara Team</p>
            </div>
        `;
        const delivery = await sendEmail(user.email, 'Your Zantara Verification Code', html, 'email_verification');
        if (!delivery) {
            await emailVerificationService.invalidateEmailVerificationChallenge(
                req.user.id,
                challenge.challengeId,
                user.email
            );
            challenge = null;
            return res.status(502).json({ message: 'Unable to deliver verification code' });
        }

        res.json({ success: true, message: 'OTP sent to email successfully' });
    } catch (error) {
        if (challenge) {
            await emailVerificationService.invalidateEmailVerificationChallenge(
                req.user.id,
                challenge.challengeId,
                challenge.user.email
            ).catch(() => {});
            return res.status(502).json({ message: 'Unable to deliver verification code' });
        }
        res.status(error.statusCode || 500).json({
            message: error.statusCode ? error.message : 'Error sending email OTP'
        });
    }
};

const verifyEmailOTP = async (req, res) => {
    try {
        const { otp } = req.body;
        if (!otp) return res.status(400).json({ message: 'OTP is required' });

        const verifiedUser = await emailVerificationService.verifyEmailVerificationChallenge(req.user.id, String(otp));
        const onboarding = await onboardingService.getStateForResponse({ userId: verifiedUser._id });

        res.json({ success: true, message: 'Email verified successfully', onboarding });
    } catch (error) {
        res.status(error.statusCode || 500).json({
            message: error.statusCode ? 'Invalid or expired OTP' : 'Error verifying email OTP'
        });
    }
};
 
const getReferralStats = async (req, res) => {
    try {
        const user = await User.findById(req.user.id);
        if (!user) return res.status(404).json({ message: 'User not found' });
 
        // 1. Get referred users (limit to 20 for now)
        const referrals = await User.find({ referrerCode: user.myReferralCode })
            .select('name phone createdAt')
            .sort({ createdAt: -1 })
            .limit(20);
 
        // 2. Get total count
        const totalReferrals = await User.countDocuments({ referrerCode: user.myReferralCode });
 
        res.json({
            success: true,
            totalReferrals,
            referrals,
            referralBalance: user.referralBalance || 0,
            totalReferralBonus: user.totalReferralBonus || 0
        });
    } catch (error) {
        res.status(500).json({ message: 'Error fetching referral stats', error: error.message });
    }
};
 
const savePushToken = async (req, res) => {
    try {
        const { pushToken } = req.body;
        console.log(`[Push Token Registration] User: ${req.user.id}, Token: ${maskSecret(pushToken)}`);
        
        if (!pushToken) {
            return res.status(400).json({ success: false, message: 'Push token is required' });
        }
        
        // Ensure it looks like a valid Expo token
        if (!pushToken.startsWith('ExponentPushToken')) {
            return res.status(400).json({ success: false, message: 'Invalid token format' });
        }

        await User.findByIdAndUpdate(req.user.id, { pushToken });
        res.json({ success: true, message: 'Push token saved' });
    } catch (error) {
        console.error('[Push Token Registration Error]:', error.message);
        res.status(500).json({ message: 'Error saving push token', error: error.message });
    }
};

module.exports = {
    register,
    login,
    profile,
    updateUser,
    forgotPassword,
    resetPassword,
    verifyEmail,
    logout,
    sendOTP,
    verifyOTP,
    sendEmailOTP,
    verifyEmailOTP,
    getReferralStats,
    changePassword,
    verifyResetOTP,
    savePushToken
}
