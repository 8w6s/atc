# Google Cloud project setup (obsolete)

> **Obsolete since v1.0.2.** ATC no longer requires your own Google Cloud
> project or OAuth client, and creating one causes `403 SERVICE_DISABLED`:
> Google bills tokens to the OAuth client's project, which has no Cloud Code
> entitlement. Just run `atc init` and `atc login`. The historical guide
> below is kept for reference only; do not follow it.


`atc` requires **your own Google Cloud project**. `atc init` will not
finish, and the proxy will not serve requests, until a project ID is
configured.

Why: every Cloud Code request is billed to a Google Cloud project. If
that project is a stale or Google-assigned one you do not control, the
backend answers:

```text
403 PERMISSION_DENIED
Cloud Code Private API has not been used in project <number> before or
it is disabled. Enable it by visiting
https://console.developers.google.com/apis/api/cloudcode-pa.googleapis.com/overview?project=<number>
reason: SERVICE_DISABLED
```

and there is nothing you can click to fix a project that is not yours.
With your own project you control the APIs, IAM and quota.

## 1. Create or pick a project

1. Open <https://console.cloud.google.com/projectcreate> and create a
   project (any name), or reuse an existing one.
2. On the console home page, copy the **Project ID** (for example
   `delta-carving-519413-r8`). It is not the project name, and it is
   not the numeric project number.

## 2. Enable the APIs

The public API that must be enabled on your project is **Gemini for
Google Cloud API** (`cloudaicompanion.googleapis.com`).

Console way:

1. Open
   `https://console.cloud.google.com/apis/library/cloudaicompanion.googleapis.com?project=<your-project-id>`
2. Click **Enable**.
3. Do the same for **Service Usage API**
   (`serviceusage.googleapis.com`) if it is not already enabled.

gcloud way:

```powershell
gcloud config set project <your-project-id>
gcloud services enable cloudaicompanion.googleapis.com serviceusage.googleapis.com --project=<your-project-id>
gcloud services list --enabled --project=<your-project-id> | findstr cloudaicompanion
```

Notes:

- Enabling is asynchronous. Wait **1-2 minutes** before retrying;
  an immediate retry can still return `SERVICE_DISABLED`.
- You need permission to enable APIs on the project
  (`serviceusage.services.enable`, e.g. Owner or Service Usage Admin).
  If the enable call itself returns 403, that is an IAM problem on
  your project, not an atc problem.
- A Google Developer Program / Code Assist license activation also
  links the license to a project and enables the Gemini for Google
  Cloud API there; that project ID works here too.

## 3. Create an OAuth client (Desktop app) in the same project

`atc` ships no embedded Google OAuth client, so account login uses
your own. Without this step login fails with:

```text
Error: Google OAuth credentials not configured.
```

1. Consent screen: open
   `https://console.cloud.google.com/auth/overview?project=<your-project-id>`,
   **Get started**, app name `atc`, your email, Audience **External**.
2. **Audience -> Test users -> Add users**: add every Google account
   you will log into atc. A new External app is in *Testing* status,
   and only listed test users can sign in.
3. **Clients -> Create Client**, Application type **Desktop app**
   (not Web application; Desktop is what allows the loopback redirect
   atc listens on), name `atc`, **Create**.
4. Copy the **Client ID** (ends with `.apps.googleusercontent.com`)
   and **Client secret** (starts with `GOCSPX-`).

`atc init` asks for both and saves them under `oauth` in
`~/.config/atc/config.json`. For automation, set
`GOOGLE_OAUTH_CLIENT_ID` / `GOOGLE_OAUTH_CLIENT_SECRET` instead.
Never commit the secret to a public repo.

## 4. Give the project to atc

```powershell
atc init --project <your-project-id>
```

or just `atc init` and type the project ID when asked. It is saved as
`customProjectId` in `~/.config/atc/config.json`. It hosts your OAuth
client and is linked during account onboarding; requests themselves
bill to each account's Google-managed project, the only project Google
provisions for the private Cloud Code API. `ATC_PROJECT_ID` / `GOOGLE_CLOUD_PROJECT`
environment variables also work for automation.

## 5. If you still get SERVICE_DISABLED for cloudcode-pa

`cloudcode-pa.googleapis.com` ("Cloud Code Private API") is a
**private** API. It does not appear in the public API Library, and a
project owner cannot always enable it from the console link in the
error message; Google has to grant that project access.

If, after enabling `cloudaicompanion.googleapis.com` and waiting for
propagation, requests still fail with `SERVICE_DISABLED` naming
`cloudcode-pa.googleapis.com` and **your** project:

1. Sign in once with the official client (Antigravity IDE or Gemini
   CLI) using the same Google account, and select your project there.
   That onboarding is what provisions Cloud Code access for the
   account/project pair.
2. Restart atc (`atc restart`) and retry.
3. If it still fails, the account/project pair has not been granted
   private API access by Google. Retrying login, regenerating OAuth
   secrets, or switching models will not change that; use an account
   that works in the official client, or a project already linked to
   a Code Assist license.

Do not keep retrying in a loop: repeated 403s are how accounts collect
bogus `[banned]` marks in older atc versions.
