/**
 * Google Cloud project id handling for atc init.
 *
 * atc requires the user to supply their own Google Cloud project: every
 * Cloud Code request is billed to a project, and running on a stale or
 * Google-assigned project the user does not control is how accounts end
 * up stuck on 403 SERVICE_DISABLED ("Cloud Code Private API has not been
 * used in project ... before or it is disabled").
 */

// Project IDs: 6-30 chars, lowercase letters/digits/hyphens, start with a
// letter, do not end with a hyphen. Project numbers are all digits.
const PROJECT_ID_RE = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/;
const PROJECT_NUMBER_RE = /^\d{6,}$/;

export function validateGcpProjectId(value) {
    const project = String(value ?? '').trim();
    if (!project) {
        return { ok: false, project, error: 'A Google Cloud project is required.' };
    }
    if (PROJECT_NUMBER_RE.test(project)) {
        return {
            ok: true,
            project,
            warning: 'That looks like a project number, not a project ID. It can work, but the project ID (e.g. delta-carving-519413-r8) is preferred.'
        };
    }
    if (!PROJECT_ID_RE.test(project)) {
        return {
            ok: false,
            project,
            error: 'Invalid project ID. Use the Project ID from Google Cloud Console (6-30 chars, lowercase letters, digits and hyphens, e.g. delta-carving-519413-r8) - not the project name.'
        };
    }
    return { ok: true, project };
}

export function projectSetupUrls(project) {
    const encoded = encodeURIComponent(project);
    return {
        console: `https://console.cloud.google.com/home/dashboard?project=${encoded}`,
        // Public API that must be enabled on the user's own project.
        geminiApi: `https://console.cloud.google.com/apis/library/cloudaicompanion.googleapis.com?project=${encoded}`,
        serviceUsageApi: `https://console.cloud.google.com/apis/library/serviceusage.googleapis.com?project=${encoded}`,
        // Private API named in SERVICE_DISABLED errors. It is not in the
        // public API Library; this link only helps if Google has granted
        // the project access to it.
        cloudCodePrivateApi: `https://console.developers.google.com/apis/api/cloudcode-pa.googleapis.com/overview?project=${encoded}`
    };
}

export function projectEnableCommands(project) {
    return [
        `gcloud config set project ${project}`,
        `gcloud services enable cloudaicompanion.googleapis.com serviceusage.googleapis.com --project=${project}`,
        `gcloud services list --enabled --project=${project} | findstr cloudaicompanion`
    ];
}
