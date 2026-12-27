# ADSXORA AI

A multilingual AI assistant with email/password accounts, persistent chat history,
image/PDF/text attachments, voice input, and light/dark themes.

## Requirements

- Node.js 20 or newer
- An OpenAI API key

## Run locally

1. Install dependencies:

   ```sh
   npm install
   ```

2. Copy `.env.example` to `.env` and set `OPENAI_API_KEY`. Replace
   `SESSION_SECRET` with a long, random value. For example:

   ```sh
   cp .env.example .env
   node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
   ```

3. Start the server:

   ```sh
   npm start
   ```

4. Open <http://localhost:3000>.

The app creates `adsxora.db` in the working directory on first start. Keep this
file backed up to retain accounts and chat history; it is excluded from Git.
The OpenAI API key is only used by the server and must not be added to browser
code or committed.

Set `PORT` to choose another port and `OPENAI_MODEL` to choose another model.
When deploying behind a trusted HTTPS reverse proxy, set `NODE_ENV=production`
so session cookies use the secure flag.
