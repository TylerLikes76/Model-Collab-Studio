# Model Collab Studio

**Turn the leading AI models into your own research symposium on any topic, chaired by the model of your choice.**

Model Collab Studio is an open-source (MIT) multi-agent AI research and collaboration workspace built from a single zero-build Node.js codebase (`app/server.mjs` + `app/index.html`). Run it locally on your Mac or desktop in under two minutes, or deploy your own private **Cloud Version** so you—and any **Guests** or **Sub-Guests** you invite—can use it from any iPhone, iPad, Android phone, Windows PC, or Mac.

## Model Lineup

- **Primary Models (Symposium Core & Directors):** **Gemini** (Default Director), **ChatGPT**, and **Claude**. Any Primary Model can chair the session as **Director**, or run solo.
- **Built-In Secondary Models (Specialist Consultants):** **Mistral** (Continental European historical, literary, philosophical, and multilingual lens), **DeepSeek** (non-Western perspective), **Grok** (contrarian & public-discourse angle), **Perplexity** (live web fact-checking & citations), **Kimi** (long-manuscript synthesis & coding), and **Amazon Ergo** (systems engineering & formal logic)—plus one-click or custom addition of any model available on OpenRouter.

## Key Capabilities

- **Six Collaboration Modes:** **Synthesis**, **Debate**, **Brainstorm**, **Sophist** (4-round all-against-all rhetorical clash with zero synthesis), **Games** (**Masquerade** anonymous identity deduction, **Parody** blind answer + target critique, and **Ventriloquist** dual voice-and-author deduction), and **Streamline** (automatic best-model routing), paired with **Auto**, **Brief**, or **Exhaustive** depth controls.
- **Depth & Resilience Built for Long Manuscripts:**
  - Attach full book-length PDFs, Word documents, spreadsheets, text files, and images (up to `750,000` characters / ~125,000 words uncut, persisted automatically across **Ask more** follow-ups).
  - **Auto** dynamically scales its zero-response window from `3.5m` on short questions up to `14m` on full-book manuscripts, streams tokens live, preserves partial responses if a model stalls mid-reply, and fails over Director synthesis automatically if a Primary Model goes down.
  - **Exhaustive** removes all app-level time limits (`0` = unlimited) with seamless multi-segment output continuation so long essays never cut off mid-sentence.
- **Persistent Live Task History & Per-Reply Actions:** Browse other chats while a prompt runs in the background, expand any individual model reply bubble, and use **View**, **Listen**, and **Share** (exact-screen multi-page PDF export, native iOS Share Sheet / desktop PDF viewer, or 1-click email) on both the synthesized answer and every individual model reply.
- **Answer-Driven Media Curation & Generation:** Curates relevant reference imagery, video, and audio alongside optional parallel AI image and video generation grounded in the completed answer.
- **Host, Guest & Sub-Guest Multi-User System:** Invite Guests to your Cloud Version with per-Guest daily Host API credit caps (or let Guests and Sub-Guests supply their own OpenRouter API key in the **Guest Control Panel**), plus optional bidirectional sync between your **Local Version** and **Cloud Version**.

## What You Need to Become Your Own Host

### Option A — Run the Local Version (Mac / Desktop, ~2 Minutes)
1. **Node.js 20+** (install free from `nodejs.org`).
2. **One OpenRouter API key** (from your OpenRouter dashboard)—or local CLI subscriptions (`claude`, `codex`, `agy`) on macOS plus OpenRouter for Secondary Models.

Clone or download this repository, open a terminal inside the project folder, and run:

```bash
npm start
```

Then open `localhost:3847` in your browser and paste your OpenRouter key in the lower-left sidebar (also accessible from your iPhone, Android phone, or another computer on the same Wi-Fi network—or via Tailscale—while your computer is awake).

### Option B — Deploy Your Own Cloud Version (iPhone, Android, PC & Mac, ~10 Minutes)
1. **Required:**
   - A fork or copy of this GitHub repository (Public or Private).
   - An **OpenRouter API key**.
   - A **Render account**—or any Docker / Node 20+ host (Railway, Fly, VPS). Connecting this repo on Render via **New → Blueprint** automatically reads `render.yaml`, mounts a persistent `/data` disk for chats and accounts, and provisions a live HTTPS Render web address.
2. **Optional Extras:**
   - **Custom Web Domain** (Cloudflare, Namecheap, Porkbun, etc.): Point a custom domain at your Render service if you want a branded address instead of the default Render subdomain.
   - **Resend Account + Verified Domain**: Enables 1-click outgoing Guest invitation emails and emailed PDF attachments directly from the app (set `RESEND_API_KEY` and `RESEND_FROM`, or paste them inside the Host email setup modal). Without Resend, you can still generate Guest invite links to copy and paste, and export or share PDFs directly on screen.

See **`DEPLOY_GUIDE.txt`** and **`USER_GUIDE.txt`** for step-by-step setup details.

> **Privacy by Default:** API keys (`app/settings.json`), chats (`app/chats.json`, `app/guest_chats/`), user records (`app/users.json`), session secrets, and uploads are excluded via `.gitignore` and never committed to git.
