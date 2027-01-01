---
title: "Let other tools read the CRM: API keys and webhooks"
section: admins
order: 75
screens: /settings/api-keys, /settings/webhooks
---
Other tools (a reporting dashboard, an automation) can read the CRM's organizations, leads, calls, emails, tasks and team through its API, with a key you make. A webhook does the opposite: the CRM tells a tool's address whenever a lead is created, changes status or gets a rep, a call is logged, or a lead replies. Nothing from outside can change the CRM this way.

## Steps

1. Open **Settings**, then [API keys](/settings/api-keys).
2. Press **New key**, give it the name of the tool that will use it, and press **Create key**.
3. Press **Copy key** and give the key to whoever sets up the tool. It is shown only once; press **Done** when it is saved.
4. Each key shows when it was last used. Open **Latest requests** under it to see its last 20 requests.
5. To stop a key, press **Revoke**, then **Revoke key**. This can't be undone; make a new key if the tool still needs one.
6. For webhooks, open **Settings**, then [Webhooks](/settings/webhooks), and press **Add webhook**.
7. Fill in the **URL** the tool gave you. Leave **Secret** empty for the CRM to make one, or type the one the tool gave you. Tick the **Events** the tool wants, then press **Add webhook**.
8. If the CRM made the secret, press **Copy secret** and give it to the tool. It is shown only once.
9. Press **Send test** to check the address answers. **Latest deliveries** shows each post, whether it was **Delivered**, and the tool's answer.

## What happens next, by itself

- A key can read everything an admin can see, whoever's leads they are. It can never change anything.
- Every request with a key is logged for 30 days. A key may make up to 600 requests a minute; past that the tool is asked to wait.
- Each webhook post is signed with the webhook's secret, so the tool can check it really came from the CRM.
- A post the tool doesn't accept is tried again after 1, 5, 15 and 60 minutes, then every hour. After 24 hours it is marked **Failed**.
- **Pause** stops new posts to a webhook. What was already waiting is sent once you press **Resume**, if it is still within its 24 hours.

## If something went wrong

- The tool says its key is refused? Check the key wasn't revoked. If it was lost, revoke it and make a new one.
- A delivery shows **Retrying** or **Failed**? Read the answer or the error under it, get the tool fixed, then press **Retry now**.
- A webhook's secret was lost? Press **Delete**, then add the webhook again and give the tool the new secret.
