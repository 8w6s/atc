/**
 * User Onboarding
 *
 * Handles provisioning of managed projects for accounts that don't have one.
 */

import {
    ONBOARD_USER_ENDPOINTS,
    ANTIGRAVITY_HEADERS,
    CLIENT_METADATA
} from '../constants.js';
import { logger } from '../utils/logger.js';
import { sleep, throttledFetch } from '../utils/helpers.js';

/**
 * Get the default tier ID from allowed tiers list
 *
 * @param {Array} allowedTiers - List of allowed tiers from loadCodeAssist
 * @returns {string|undefined} Default tier ID
 */
export function getDefaultTierId(allowedTiers) {
    if (!allowedTiers || allowedTiers.length === 0) {
        return undefined;
    }

    // Find the tier marked as default
    for (const tier of allowedTiers) {
        if (tier?.isDefault) {
            return tier.id;
        }
    }

    // Fall back to first tier
    return allowedTiers[0]?.id;
}

/**
 * Onboard a user to get a managed project
 *
 * @param {string} token - OAuth access token
 * @param {string} tierId - Tier ID (raw API value, e.g., 'free-tier', 'standard-tier', 'g1-pro-tier')
 * @param {string} [projectId] - Optional GCP project ID (required for non-free tiers)
 * @param {number} [maxAttempts=10] - Maximum polling attempts
 * @param {number} [delayMs=5000] - Delay between polling attempts
 * @param {{fetchImpl?: Function}} [options]
 * @returns {Promise<string|null>} Managed project ID or null if failed
 *
 * A 400/401/403 (or a completed response without a project) from one
 * endpoint falls through to the next endpoint instead of giving up; only an
 * explicit invalid_grant aborts immediately.
 */
export async function onboardUser(token, tierId, projectId = undefined, maxAttempts = 10, delayMs = 5000, options = {}) {
    const fetchImpl = options.fetchImpl || throttledFetch;
    if (!tierId || typeof tierId !== 'string') {
        logger.warn('[Onboarding] Missing or invalid tierId, skipping onboarding');
        return null;
    }

    const metadata = { ...CLIENT_METADATA };

    if (projectId) {
        metadata.duetProject = projectId;
    }

    const requestBody = {
        tierId,
        metadata
    };
    // Note: Do NOT add cloudaicompanionProject to requestBody
    // Reference implementation only sets metadata.duetProject, not the body field
    // Adding cloudaicompanionProject causes 400 errors for auto-provisioned tiers (g1-pro, g1-ultra)

    logger.debug(`[Onboarding] Starting onboard with tierId: ${tierId}, projectId: ${projectId}`);

    for (const endpoint of ONBOARD_USER_ENDPOINTS) {
        for (let attempt = 0; attempt < maxAttempts; attempt++) {
            try {
                const response = await fetchImpl(`${endpoint}/v1internal:onboardUser`, {
                    method: 'POST',
                    headers: {
                        'Authorization': `Bearer ${token}`,
                        'Content-Type': 'application/json',
                        ...ANTIGRAVITY_HEADERS
                    },
                    body: JSON.stringify(requestBody)
                });

                if (!response.ok) {
                    const errorText = await response.text();
                    logger.warn(`[Onboarding] onboardUser failed at ${endpoint}: ${response.status} - ${errorText}`);
                    if (errorText.includes('invalid_grant')) {
                        return null;
                    }
                    if (response.status === 400 || response.status === 401 || response.status === 403) {
                        break; // Try next endpoint (daily -> prod)
                    }
                    if ((response.status === 429 || response.status >= 500) && attempt < maxAttempts - 1) {
                        await sleep(Math.min(delayMs * (attempt + 1), 15000));
                        continue;
                    }
                    break; // Try next endpoint
                }

                const data = await response.json();
                logger.debug(`[Onboarding] onboardUser response (attempt ${attempt + 1}):`, JSON.stringify(data));

                // Check if onboarding is complete
                const companion = data.response?.cloudaicompanionProject;
                const managedProjectId = typeof companion === 'string' ? companion : companion?.id;
                if (data.done && managedProjectId) {
                    return managedProjectId;
                }
                if (data.done && !managedProjectId) {
                    logger.warn(`[Onboarding] onboardUser completed without managed project ID at ${endpoint}, trying next endpoint`);
                    break; // Try next endpoint (daily -> prod)
                }

                // Not done yet, wait and retry
                if (attempt < maxAttempts - 1) {
                    logger.debug(`[Onboarding] onboardUser not complete, waiting ${delayMs}ms...`);
                    await sleep(delayMs);
                }
            } catch (error) {
                if (error?.code === 'invalid_grant' || error?.permanent) return null;
                logger.warn(`[Onboarding] onboardUser error at ${endpoint}:`, error.message);
                break; // Try next endpoint
            }
        }
    }

    logger.warn(`[Onboarding] All onboarding attempts failed for tierId: ${tierId}`);
    return null;
}
