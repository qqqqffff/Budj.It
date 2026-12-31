# Hosting `apple-app-site-association` on the Debian server

iOS uses this file to hand `https://budjit.apollo-sfs.com/plaid-oauth` to the Budj.It app when a
bank's own site or app finishes signing in. These steps make the server's nginx serve it.

## What has to be true

| | |
| --- | --- |
| URL | `https://budjit.apollo-sfs.com/.well-known/apple-app-site-association` |
| Response | `200`, `Content-Type: application/json`, no redirect, no sign-in |
| File name | No `.json` extension |
| App ID | `2R46Z987AY.apollorowe.Budj-It` (team ID, then bundle ID) |

It must be on the `budjit.` host, because the app's entitlement is
`applinks:budjit.apollo-sfs.com`. The file Apollo SFS serves on `apollo-sfs.com` does not count
for it.

On 30 December 2026 this URL returned the website's HTML, and Apple's cache reported
`SWCERR00401 Bad JSON content`.

## 1. Add it to the nginx site

Edit `deploy/nginx.conf` **in the Budj.It repository**. In the `server` block that listens on 443,
add this above `location /`:

```nginx
    # iOS universal link for Plaid's bank sign-in. Apple's servers fetch this, so
    # no country gate and no session.
    location = /.well-known/apple-app-site-association {
        default_type application/json;
        return 200 '{"applinks":{"details":[{"appIDs":["2R46Z987AY.apollorowe.Budj-It"],"components":[{"/":"/plaid-oauth"}]}]}}';
    }
```

The JSON sits in the config, so there is no separate file to copy to the server or to restore after
a manager handover.

Do not edit `/etc/nginx/conf.d/budjit.conf` by hand. The next deploy overwrites it from
`deploy/nginx.conf`.

## 2. Get the change onto the server

Commit and push from your Mac. Then, on the server, pull in the Budj.It checkout (the one beside
`apollo-sfs`) and check that it is on the branch you pushed.

## 3. Deploy

From the Budj.It checkout on the server:

```bash
sudo ./deploy/deploy.sh deploy --test   # walk through it, changing nothing
sudo ./deploy/deploy.sh deploy
```

Use `deploy`, not `release`: only `deploy` installs the nginx site. It also backs up the database,
applies migrations and rolls out the code in the checkout, then runs `nginx -t` and reloads nginx.

## 4. Check it

From any machine:

```bash
curl -i https://budjit.apollo-sfs.com/.well-known/apple-app-site-association
```

Expect `HTTP/2 200`, `content-type: application/json` and the JSON above.

Then check what Apple has, which is what iPhones actually read:

```bash
curl -i https://app-site-association.cdn-apple.com/a/v1/budjit.apollo-sfs.com
```

Apple caches the answer, including failures, so this can lag behind your server. Wait at least an
hour before treating an old error as real.

## 5. Check it on an iPhone

1. In the Apple developer portal, confirm the app ID `apollorowe.Budj-It` has **Associated
   Domains** turned on. Xcode's automatic signing normally does this.
2. Delete the app from the phone and install it again. iOS reads the file at install time.
3. Paste `https://budjit.apollo-sfs.com/plaid-oauth` into Notes and long-press it. **Open in
   Budj.It** should be offered. Typing the address into Safari does not open the app.

To skip Apple's cache while testing a development build, change the entitlement to
`applinks:budjit.apollo-sfs.com?mode=developer` and turn on Settings > Developer > Associated
Domains Development on the phone. Remove `?mode=developer` before releasing.

## If it fails

| Symptom | Likely cause |
| --- | --- |
| HTML comes back | The nginx site was not reinstalled, or the server's checkout is out of date |
| `403` or a challenge page | A Cloudflare WAF or bot rule. Skip it for this path |
| `301` or `302` | A Cloudflare redirect rule. Apple does not follow redirects |
| curl is right, Apple's copy is wrong | Apple's cache has not refreshed yet |
| Apple's copy is right, link opens Safari | Reinstall the app, and check the team and bundle ID |

## When the app ID changes

The server code has the same route (`IOS_APP_ID` in `server/src/app.ts`). nginx answers first in
production, so change **both** `deploy/nginx.conf` and `IOS_APP_ID`.
