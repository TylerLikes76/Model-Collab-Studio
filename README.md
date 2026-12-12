# Model Collab Studio

**Turn the leading AI models into your own research symposium on any topic, chaired by the model of your choice.**


## Overview

Model Collab Studio brings frontier language models together in a single, distraction-free classical workspace. Pick any primary model (Gemini, Claude, ChatGPT, or Mistral) to chair the session as Director, bring in secondary specialists (DeepSeek, Grok, Perplexity, Kimi, Ergo), and inspect both the unified synthesis and every individual reply.

## Key Features

- **Choose Your Symposium Chair:** Select Gemini, Claude, or ChatGPT to direct the team, or run any primary or secondary model solo.
- **Four Collaboration Modes:** Switch between Ask team, Debate, Review, and Brainstorm, with Auto, Brief, or Exhaustive depth controls.
- **Inline Editing & Unified Threads:** Edit any previous prompt in place to re-run the full team fresh, and continue deeper inquiries with Ask more follow-ups.
- **Multi-Model Media Curation & Generation:** Gather curated images, video, audio, and reference files sorted by the Director, plus parallel image and video generation with Save and Send cards.
- **Unified Mac & Cloud Architecture:** Run locally on macOS or deploy to the cloud with Host and Guest accounts, per-guest usage tracking, and persistent storage.

## Quick Start

Run locally with `npm start`, then add your OpenRouter API key in the sidebar to connect all models at once.

To deploy to the cloud, connect this repository to Render as a Blueprint using `render.yaml` and `Dockerfile`, and set `HOST_EMAIL` and `OPENROUTER_API_KEY`. See `DEPLOY_GUIDE.txt` and `USER_GUIDE.txt` for full setup details.

> **Privacy by Default:** Local chats, API keys, user records, and uploads are excluded via `.gitignore`.
