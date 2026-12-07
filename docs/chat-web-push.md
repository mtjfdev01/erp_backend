# Chat Web Push Notifications

ChatTask uses the backend Web Push API to deliver generic new-message alerts when a recipient has no active chat socket. The service worker opens the relevant conversation when the user clicks an alert.

## Configure VAPID in Railway

Generate a VAPID key pair in the backend repository:

```powershell
npx web-push generate-vapid-keys
```

Set these variables in the ERP backend Railway service:

- `VAPID_PUBLIC_KEY`: generated public key
- `VAPID_PRIVATE_KEY`: generated private key (keep secret; never commit it)
- `VAPID_SUBJECT`: contact URI, for example `mailto:admin@example.com`

Redeploy the backend after configuring the variables. TypeORM synchronization creates the `chat_push_subscriptions` table.

## Enable on a device

Users must open ChatTask over HTTPS, sign in, open **Profile**, and select **Enable notifications**. This explicit action requests browser permission and registers the device. Logging out removes the current device's push subscription.

Push delivery requires a browser and operating system that support Web Push. On iOS/iPadOS, install ChatTask to the Home Screen first. Message contents are not included in push payloads.
