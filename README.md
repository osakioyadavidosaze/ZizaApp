Ziza# Ziza App

Ziza is a private-number messenger built with Next.js, TypeScript, and Supabase. This workspace includes the frontend, username-only Auth adapter, and Supabase migrations.

## Step 1: Supabase database

Apply all SQL migrations in `supabase/migrations/` to a Supabase project in timestamp order:

```powershell
npx supabase login
npx supabase link --project-ref YOUR_PROJECT_REF
npx supabase db push
```

After the migrations are applied, run [`supabase/final_fix.sql`](./supabase/final_fix.sql) once in the Supabase SQL Editor. It safely aligns Vault access, storage policies, and Realtime publication settings for deployments that have older or partially applied schema fixes.

The migrations provide:

- A permanent, randomly generated, unique 10-digit Ziza Number on Auth signup. The database stores digits only; format it as `XXX-XXX-XXXX` for display.
- Exact-number-only discovery through `lookup_ziza_number` and contact requests through `send_contact_request`; neither exposes a user directory. Contact approval and direct-conversation creation are server-validated RPCs.
- RLS-protected profiles, contacts, conversations, members, messages, reactions, receipts, streaks, stories, and private media buckets.
- Message reply references, edits/deletes-for-everyone fields, voice-note duration metadata, sender-selected message expiry, story expiry after 24 hours, and read-receipt preferences.
- Private `chat-media` and `story-media` buckets with participant/accepted-contact access rules for voice notes and image stories.
- A private `vault` bucket plus owner-scoped `folders` and `files` metadata. File display names remain exact in PostgreSQL; only object keys are sanitized.
- Group conversations with Unicode display names and accepted-contact membership checks.
- Call-history message types and private Realtime topics for call signaling.
- Direct-chat streaks that complete when both participants send a message within a rolling 24-hour window. The UI shows an expiry warning during the final four hours and hides expired counts.
- Rolling streak timestamps, block relationships enforced by server policies and RPCs, and an independent per-member unread cursor.

For signup, set Auth user metadata with `username` (3–24 letters, numbers, or underscores) and optionally `display_name`. The database trigger creates the profile and Ziza Number in the same Auth transaction.

Online presence and typing should use authenticated Supabase Realtime Presence/Broadcast, not persisted profile flags. The UI must honor `hide_online_status`; ephemeral presence is not a substitute for authorization. `read_receipts_enabled` prevents `mark_message_read` from recording a receipt. A sender's disappearing-message preference is applied to their newly sent messages.

## Run the app

Install dependencies, copy `.env.local.example` to `.env.local`, and set the Supabase project URL and anon key:

```powershell
npm install
npm run dev
```

Required public environment variables:

```dotenv
NEXT_PUBLIC_SUPABASE_URL=
NEXT_PUBLIC_SUPABASE_ANON_KEY=
```

Login uses usernames directly and does not require a server-side service key. Ziza Numbers remain available for contact discovery, but are not accepted as login identifiers.

Supabase Auth does not provide a native username/password provider. This app maps usernames to non-deliverable internal aliases in the browser; configure Auth to disable email confirmation for signup. Do not ask users for a real email or phone. Username-only account recovery is not implemented yet, so configure and test a separate recovery process before production.

The Next.js app uses static export (`output: "export"`). `npm run build` generates the deployable site in `out/`; authentication and app data requests go directly to Supabase from the client. No Next.js API route or server runtime is required.

## Implemented routes

- **`/`** — Signup/login and post-signup Ziza Number/QR reveal.
- **`/chat`** — Responsive conversation list and chat, contact requests, exact-number lookup/QR scanning, realtime messages/presence/typing, reactions, replies, edits, deletes, attachments, and voice notes with record, cancel, preview, and retry controls.
- **`/stories`** — Create text/photo stories and view active stories from accepted contacts.
- **`/settings`** — Privacy controls, notifications, Pro cosmetics, platform downloads, and blocked accounts.
- **`/vault`** — Private folders, plan-based storage quotas, original-name downloads, rename/delete, and special-character-safe filtering.

The landing page and settings include Android APK and Windows desktop download links for web users. These links are hidden inside Capacitor and Electron apps.

Voice notes and stories use private Storage buckets and short-lived signed URLs. Story images are resized and compressed before upload; active stories appear in the chat sidebar and open in a timed viewer. The UI hides expired messages, stories, and streaks, but scheduled physical cleanup still needs to be configured.

The chat supports group creation from accepted contacts, existing message replies/reactions/edits/read receipts, voice notes, and direct sharing of vault files without copying the object. Audio/video calls use peer-to-peer WebRTC with Supabase Realtime signaling, screen sharing on video calls, camera/microphone controls, and call-history messages. Group calls use a full mesh, so each participant sends media directly to every other participant.

Call signaling and media are different services: Supabase Realtime carries only private signaling messages, while WebRTC carries encrypted peer media. The client uses a public STUN server and does not include a TURN relay. Calls can fail on restrictive NAT/firewall networks; group mesh performance decreases as participant count grows. Screen capture and camera support vary by browser and mobile OS.

Apply the migrations before using these features:

```powershell
npx supabase db push
```

The vault bucket permits objects up to 1 GiB, subject to the Supabase project's own storage limits. The client reports upload, metadata, signing, and cleanup errors; orphaned objects from a failed cleanup need normal Storage maintenance.

## PWA and Android app

The App Router manifest at `/manifest.webmanifest` and the icons in `public/icons/` enable browser installation over HTTPS. The app uses standalone display mode and mobile safe-area insets; offline use is not configured.

The Capacitor Android project packages the static `out/` site locally. Supabase-backed features still require network access, but the web bundle is not fetched from a hosted URL at runtime. Android declares Internet, microphone, audio-routing, and optional camera permissions. iOS packaging is not included in this repository; enable camera/microphone usage descriptions in the generated iOS app before testing calls.

## Pro cosmetics, Vault quota, and notifications

After applying the normal migrations and `final_fix.sql`, run [`supabase/pro_upgrade.sql`](./supabase/pro_upgrade.sql), [`supabase/paystack_pro.sql`](./supabase/paystack_pro.sql), and [`supabase/push_notifications.sql`](./supabase/push_notifications.sql) in the Supabase SQL Editor. These add Pro entitlements, payment records and server-only payment application, the Vault quota enforcement, the self-scoped native push-token registry, and secure Realtime call-notification policies.

The Free Vault limit is 100 MiB and Ziza Pro is 10 GiB. Pro payments are verified server-side with Paystack before an entitlement or vanity number is applied. The public test key is configured in local `.env.local` and as a code fallback; replace it with `NEXT_PUBLIC_PAYSTACK_PUBLIC_KEY` at build time for production. Never put the Paystack secret key in a `NEXT_PUBLIC_*` variable or commit it. The monthly purchase is a one-time charge granting 30 days and does not auto-renew; automatic renewal requires a configured Paystack subscription plan.

Run [`supabase/functions/verify-paystack`](./supabase/functions/verify-paystack/index.ts) with `npx supabase functions deploy verify-paystack --no-verify-jwt`, then set the server-side secret with `npx supabase secrets set PAYSTACK_SECRET_KEY=sk_test_...`. Configure the Paystack `charge.success` webhook URL as `https://<project-ref>.supabase.co/functions/v1/verify-paystack`; the function validates the webhook signature and rechecks each transaction with Paystack. The SQL enables `pg_cron` to expire monthly Pro access every 15 minutes.

Notifications can be enabled and tested in `/settings`. Web uses the Notification API when the app is open but unfocused; Electron routes notifications through the main process. Web and Electron call alerts use authenticated, conversation-scoped Realtime channels. Android falls back to local notifications while Realtime is active and uses FCM for background delivery. For Android push delivery:

1. Register the Firebase Android app with package ID `com.zizaapp.app` and place its `google-services.json` in `android/app/` (do not commit that file).
2. Deploy `supabase/functions/send-push` with `npx supabase functions deploy send-push`.
3. Configure the Supabase Edge Function secrets `FCM_PROJECT_ID`, `FCM_CLIENT_EMAIL`, and `FCM_PRIVATE_KEY` using a Firebase service account permitted to send FCM messages. Never put this private key in a `NEXT_PUBLIC_*` variable or commit it.
4. Run `npx cap sync android`, rebuild the Android app, then allow notifications in the app's settings. The Android notification channel uses device sound and vibration settings.

Without the Firebase app configuration and Edge Function secrets, Android can still use local notifications while its Realtime connection is active, but cannot receive pushes after Android suspends the app. Web notifications likewise require the app page to remain open; browser push delivery after the page closes is not configured.

Pro themes update the app accent colors. Android Pro icon selections switch among launcher activity aliases; other platforms store the selected icon for account consistency but cannot change their installed launcher icon through this Android-only integration.

Electron loads the same static export through a locked-down `ziza://app` protocol, requests camera/microphone permission only for this app origin, asks the user to select a screen/window for capture, and defaults downloads to the original filename. Build the Windows installer with:

```powershell
npm run electron:build
```

The NSIS installer is generated in `dist/` as a standalone `ZizaApp Setup` `.exe`. To run the desktop app without packaging, use `npm run build` followed by `npm run electron`.

To sync the native project and open it in Android Studio (with the Android SDK installed):

```powershell
npm run build
npx cap sync android
npx cap open android
```

After changing the Capacitor config or adding native plugins, run `npx cap sync android` again.

## Product blueprint

### Routes and user flows

- **`/` — Landing and authentication:** signup and login tabs. Signup collects display name, username, and a strong password; do not offer a 4-digit PIN as the account password. After successful signup, load the server-created profile before showing a celebratory Ziza Number modal with copy and QR-download actions. Login accepts a username.
- **`/chat` — Chat dashboard:** desktop split layout with a conversations sidebar and chat panel; on mobile, show one panel at a time with an explicit back-to-chat-list navigation action.
- **Sidebar:** profile/number/copy controls, active story groups and a My Story photo-capture action, settings, exact-number search, QR scanner entry, and chat rows showing the other person's name, last message, time, unread count, and active streak/warning state.
- **Conversation panel:** contact/group name, privacy-aware online/offline/typing status, streak state, disappearing-message preference and block actions, replies, edits, delete-for-everyone, emoji reactions, read ticks, attachments, voice-note recording, preview, playback, and retry; voice/video call controls and in-call screen sharing are available in active conversations.
- **`/stories` — Stories:** create a short text or compressed photo story, view active stories from accepted contacts, and show each story's remaining lifetime. `/chat` includes a full-screen timed viewer with tap/keyboard navigation.
- **`/settings` — Privacy and account:** hide online status, disable read receipts, choose the default disappearing timer, choose dark/light theme, and manage blocked users. Session management and a device-local app lock are not implemented.

### Product rules and interaction details

- Store Ziza Numbers as exactly 10 digits and format only for display. QR codes should encode an app link containing the number, not a public profile URL. Scanning must feed the same exact-number lookup flow as manual entry.
- Exact-number lookup returns only the minimum profile preview needed to confirm a contact request. It must not support partial matches, directory browsing, or unauthenticated lookup. Add rate limits and generic error responses to reduce account enumeration.
- A contact request is not an accepted contact. Only accepted relationships can start direct chats or view stories. Add a block action that prevents new requests/messages and hides presence/stories in both directions; block state must be enforced server-side, not only hidden in the UI.
- Presence and typing are ephemeral Realtime signals. Do not infer online status from old timestamps when the user has hidden it. Read ticks are created only when the reader has enabled read receipts; message delivery and unread tracking must remain separate from read receipts.
- Use private Storage buckets and short-lived signed URLs. Vault sharing adds access only for members of the conversation and keeps the file in its original bucket. The voice recorder handles browser permission denial and codec fallbacks; waveform rendering is a playback visualization, not a requirement to store waveform samples.
- Expired content should become unavailable immediately through queries and Storage authorization. A scheduled cleanup job should later remove expired rows and orphaned objects.
- Theme choice and app lock are device preferences. Do not treat either as account authentication or authorization.

### Remaining data-model and product decisions

The frontend and migrations cover the core flows, but these items still need decisions or production work:

1. **Number prefixes are not enforced.** The generator currently creates any unique 10-digit number. Decide whether numbers must start with `77`, `88`, or another prefix before launch; do not retrofit by changing existing permanent numbers.
2. **Account recovery is not implemented.** A 4-digit PIN is too weak for primary authentication. Keep strong passwords and design recovery that does not rely on email/SMS before production.
3. **Disappearing messages are sender-preference based.** A user's default timer applies to messages they send; confirm that this matches the intended conversation UX.
4. **Unread badges are based on the latest 300 fetched messages per conversation.** Add message pagination and compute complete unread totals if exact counts beyond that window are required.

These are intentional prerequisites, not frontend-only details: RLS, RPCs, and Realtime policies must enforce the same rules as the interface.

## Important production follow-ups

- Configure Auth password policy, signup rate limits, CAPTCHA/abuse controls, and recovery without requiring a phone number or email as an identity.
- Add database-backed rate limiting for exact-number lookup and contact requests before public launch; RLS prevents directory reads but does not itself prevent repeated guesses.
- Schedule cleanup of expired messages, stories, and orphaned Storage objects. Expiry timestamps and query policies hide expired content; they do not physically delete it.
- Restrict document uploads further if the supported file types need to be narrower. Keep uploads private and deliver them with short-lived signed URLs.
- Configure and validate Supabase Realtime authorization for the tables/channels used by the app. Do not broadcast private profile fields or message content to non-members.
