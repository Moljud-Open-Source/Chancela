# Sign in with Chancela

For the developer of an app that will let Chancela sign its users in. By the end, someone who signed in to Chancela is signed in to your app, with no sign-in page of your own, and your backend knows their e-mail and the props it may read.

Your app can run anywhere: under the same domain as Chancela, under another one, on `workers.dev`, on `localhost`. Cookies never cross from Chancela to your app. Your app sends the person to Chancela and receives them back with a one-time code, which it trades for a token of its own. Someone already signed in to Chancela comes straight back, with no screen shown.

## Before you start

- An administrator has registered your app in the panel and given you its **credential** (`chk_…`). Keep it on your server only. See [api.md](api.md#credential).
- An administrator has listed your app's **sites** (`https://app.example.org`; `http://localhost:3000` is accepted for development) under *Sites of this app*. Chancela sends people back only to registered sites.

## The code

The same lines as the panel shows under *Code for the app*. In your backend, on every request:

```js
const token = query.chancela_code ?? cookies["chancela_app_session"];
const answer = await fetch("https://chancela.example.org/api/v1/sessions/resolve", {
  method: "POST",
  headers: { Authorization: "Bearer " + CHANCELA_KEY, "Content-Type": "application/json" },
  body: JSON.stringify({ token, return_url: currentUrl }),
}).then((response) => response.json());

if (answer.next) return redirect(answer.next, { "Set-Cookie": answer.set_cookie }); // to sign in, or back here signed in
// answer.email, answer.admin and answer.props: the person is signed in.
```

That is all. One call, one field to look at:

- **`answer.next` is an address**: send the person there, with `answer.set_cookie` as a `Set-Cookie` header when it is present. Either they are not signed in and `next` is Chancela's sign-in page, or they just came back from it and `next` is the same address they are at, cleaned of the code.
- **`answer.next` is `null`**: the person is signed in. `answer.email` says who, `answer.admin` whether they are an administrator of Chancela, and `answer.props` what your app keeps about them.

Keep the two-way lookup of `token` as it is: it is what makes your own cookie and the one-time code both work with one block.

## What happens behind it

1. **Your backend has no token** (or one that no longer works). It calls `sessions/resolve` and gets:

   ```json
   { "valid": false, "next": "https://chancela.example.org/auth/app/start?app=app_x7f…&return=https%3A%2F%2Fapp.example.com%2Forders" }
   ```

2. **Redirect the browser to `next`.** Never build that address yourself: Chancela did, with your app's id and the return address already checked. If the person is not signed in to Chancela, they go through the Google sign-in; if they are, nothing is shown.

3. **Chancela sends the person back with a code:**

   ```
   302 → https://app.example.com/orders?chancela_code=K9d…
   ```

   The code lasts **60 seconds**, works **once** and only for your app. A person can get at most 30 codes in ten minutes; past that, Chancela shows them an error page.

4. **The same call trades the code for a token.** Your backend finds `chancela_code` in the address, sends it as `token`, and gets:

   ```json
   {
     "valid": true, "email": "ana@example.org", "expires_at": 1764460800000, "admin": false, "root": false, "props": { "role": "user" },
     "token": "7Hs…",
     "next": "https://app.example.com/orders",
     "set_cookie": "chancela_app_session=7Hs…; Path=/; Max-Age=43180; HttpOnly; SameSite=Lax; Secure"
   }
   ```

   Send `set_cookie` as a `Set-Cookie` header and redirect to `next`: the same address without the code, so it does not stay in the address bar or history. The code is now used up. (`Secure` is left out when the site is `http://localhost`, where browsers would otherwise drop the cookie.)

5. **Every later request** carries your `chancela_app_session` cookie. The answer is `valid: true` with e-mail, `admin`, props and `next: null`, or `valid: false` with a fresh `next` when the token no longer opens anything: the person signed out of Chancela, the 12-hour session ended, or they were deactivated. The same redirect handles it.

## `return_url`

`return_url` is where the person should land after signing in, and where they are sent back to with the code. Pass the address they are at: Chancela strips any old `chancela_code` from it. It must be on one of your registered sites, or the answer is `422 return_url_not_allowed`.

It is optional. Without it, the person lands on the front page of your app's first registered site (alphabetically) and loses the page they were on. With no site registered at all, there is nowhere to send anyone: the answer is `valid: false` with `next: null`.

## Error pages the person may see

These come from Chancela's sign-in route and mean the app sent something wrong. They are shown to the person, in their language, with no redirect.

| The page says | Why |
|---|---|
| The app that sent you here is not registered | `app` is not the id of a registered app. Redirect to the `next` you received, not to an address of your own. |
| …asked to send you back to an address that is not registered | `return` is not on one of your sites. Ask the administrator to add the site, or fix `return_url`. |
| Too many sign-ins in a short time | More than 30 codes for this person in ten minutes. Your app is probably redirecting in a loop: check that you send `set_cookie` back to the browser. |

## What to know

- **Ask on every request**, or at least often. The answer is only true at the moment you ask. If you cache it for five minutes, someone who signed out of Chancela stays signed in to your app for five minutes.
- **To sign someone out of your app alone**, delete your `chancela_app_session` cookie. Your app cannot end the person's session at Chancela: the next time they are sent there, they come straight back signed in. An app that must sign people out on its own keeps its own session on top of this one.
- **Known limit: someone can be signed in as another person on purpose.** Your app keeps nothing between sending the person away and receiving them back. An attacker can sign in as themselves, copy the address of step 3 and get a victim to open it within 60 seconds: the victim is then using the attacker's account in your app without noticing. If that matters for your app (people type things into it that the account's owner should not see), set a random value in a cookie before step 2, add it to `return_url` as a query parameter, and in step 4 refuse a code whose `return_url` value does not match the cookie.
- **Your app still needs its own protection against forged requests (CSRF)** for what people do in it. Chancela only tells you who they are.
- A `401` from `sessions/resolve` means your **credential** is wrong, never the person's token. A bad token is an ordinary `200` with `valid: false`. A deactivated user answers the same as a signed-out one.
- `sessions/check` is the first name of this route and still works, with the same answer.
- **Scripts and agents have no browser.** If your app should also answer them, let people create personal API tokens for it in Chancela and check each one with `POST /tokens/resolve`. See [api.md](api.md#post-tokensresolve).
