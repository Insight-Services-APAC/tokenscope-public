# Send feedback to GitHub as issues

People send feedback from the button in TokenScope's header. TokenScope can make a GitHub
issue for every piece by itself, and bring the answer and the outcome back to the person who
sent it. It is off until you set it up. You need a GitHub App and about ten minutes.

Without this, Admins read feedback in Admin, Feedback and can open an issue by hand.

## What goes to GitHub

The whole text, with nothing taken out and long lines wrapped, the kind (wrong, or an idea), the sender's name and role, the
page, the version and the browser, and a link to the picture if there is one. The picture
itself stays in TokenScope: the link asks for a sign-in, and each opening is in the audit log.

Everybody who can read the repository can read this. Tell your privacy team before you turn it
on. A public repository is refused.

## 1. Choose the repository

A private or internal repository on github.com, with issues turned on.

## 2. Create the GitHub App

An App you already have for this repository works too, if it may read and write issues. Do not
use the App that reads your Copilot billing: this one needs less.

1. In GitHub, open the settings of the organisation that owns the repository, then
   **Developer settings**, **GitHub Apps**, **New GitHub App**.
2. **GitHub App name**: for example "TokenScope feedback". It has to be unique in GitHub and
   shorter than 34 characters.
3. **Homepage URL**: the address of your TokenScope.
4. **Webhook**: clear **Active**. TokenScope asks GitHub every 15 minutes and receives nothing.
5. **Permissions**, **Repository permissions**, **Issues**: **Read & write**. Leave the rest as
   it is. GitHub adds **Metadata**, read only, by itself.
6. **Where can this GitHub App be installed?**: **Only on this account**.
7. **Create GitHub App**. Note the **App ID** on the page that opens.

## 3. Make a private key

On the App's page, open **Credentials**, **Key pairs**, and press **New key** (earlier GitHub
screens: **Private keys**, **Generate a private key**). Your browser downloads a `.pem` file.
GitHub does not show it again, and the key does not expire.

## 4. Install the App on the one repository

On the App's page: **Install App**, **Install** next to the organisation, **Only select
repositories**, choose the repository, **Install**.

## 5. Give TokenScope the key

The key is a deployment secret. It is never typed into TokenScope. Turn the file into one line:

```bash
base64 < tokenscope-feedback.private-key.pem | tr -d '\n'
```

- **Azure template:** put the result in your secrets file as `GH_APP_KEY_FEEDBACK` and apply
  ([Deploy to Azure](DEPLOY-AZURE.md)). It becomes the Key Vault secret
  `github-app-key-feedback`. **Pass the value every time you apply.** An apply without it leaves
  the secret in the Key Vault but takes the key away from the app, and feedback then waits. The
  other optional provider keys work the same way.
- **Anywhere else:** set `NUXT_GITHUB_APP_KEY_FEEDBACK` on the app and restart it.

The PEM text itself works too, also when its line breaks became spaces or `\n`. Then delete the
downloaded file.

## 6. Turn it on

In TokenScope: Admin, Settings, Feedback settings.

1. **GitHub repository**: `https://github.com/<owner>/<repository>`.
2. Tick **Make an issue for every piece of feedback** and fill in the **GitHub App id**.
3. Press **Check the connection**. If something is missing, it says what.
4. **Save**. Saving runs the same check, and stays off if the check fails.

It starts with the next feedback. Feedback sent earlier does not go to GitHub, because its
sender was told that only Admins read it.

## Working in GitHub

- **Answer the sender:** write a comment whose first line is exactly `To reporter:`. The lines
  after it reach their Inbox within about 15 minutes. All other comments stay in GitHub. Editing
  a comment after it was sent changes nothing in TokenScope.
- **Close as completed:** the sender sees Fixed. **Close as not planned or as duplicate:** Not
  planned. **Open again:** Noted.
- What the sender writes back becomes a comment and opens a closed issue again. An Admin's
  answer in TokenScope becomes a comment too.
- A `To reporter:` comment counts only when its author has access to the repository: read is
  enough. TokenScope asks GitHub for that. In an internal repository, that can be everybody in
  your enterprise. A comment written by an app never counts.
- When the sender deletes their feedback, the issue stays and gets nothing more. Delete it in
  GitHub if it has to go.

## When something is wrong

- TokenScope checks that the repository is not public right before it writes each issue and
  comment.
- Sending never waits for GitHub. What could not go is tried again every 15 minutes.
- After an hour, Admins get a count on Admin, Feedback with the reason. If the repository
  becomes public, TokenScope stops at once and tells them.
- A demo, and a deployment whose `environment` is `sandbox`, never calls GitHub for this.
- If the reason is that the private key is missing and it worked before, the last apply was run
  without `GH_APP_KEY_FEEDBACK`. Apply again with it.
- If you make a new key, replace the secret and apply again.

GitHub changes its screens now and then. The names above are from its documentation of December
2026: [registering an App](https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/registering-a-github-app),
[private keys](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/managing-private-keys-for-github-apps),
[installing your own App](https://docs.github.com/en/apps/using-github-apps/installing-your-own-github-app).
