# QuickChat

<p align="center">
  <img src="docs/splash.png" alt="QuickChat: open a room, share the link, tap Summarize. A phone shows a coffee-order chat summarized as four drinks." width="100%">
</p>

**Try it:** <https://quick-chat.ehsanr-web.workers.dev> (the demo allows 10 new rooms a day, and shows what is left)

A temporary group chat you open with a link. No accounts. Rooms are deleted after 24 hours, or sooner if the person who opened one ends it. Cloudflare Workers AI summarizes the chat when the room's creator asks.

## Run it

```bash
npm install
npm run dev        # http://localhost:8787
npm test           # rules and summary parsing
npm run test:room  # a real three-person room; needs `npm run dev` running
```

Local development needs `wrangler login`, because Workers AI has no local version. It uses your real daily allowance.

`npm run deploy` puts it on `quick-chat.<your-subdomain>.workers.dev`.

## How it works

| Part | Job |
|---|---|
| `public/` | The page. Plain HTML, CSS and JavaScript, no build step. |
| `src/index.js` | Opens rooms and connects people to them. |
| `src/room.js` | One Durable Object per room: messages, typing, summaries, deletion. |
| `src/budget.js` | Limits how many new rooms can be opened, and counts the day's neurons. |
| `src/summary.js` | Prompts, and the parsing of what the models send back. |

**The summary button.** Clef Flash reads the chat at the first message, the third, then every four, and picks one of four labels: Round up, Count votes, List actions or Summarize. If it is unsure, the button says Summarize. "Something else" takes a typed question instead. Only the person who opened the room has these buttons, because only their browser holds that room's key. Everyone sees the summary.

**Summaries.** Gemma 4 26B writes them, and the code does the counting. A summary is reused until the chat changes. One message is enough, so you can paste notes, an email or another chat, summarize it, and discuss it underneath.

**Neurons.** Cloudflare measures AI use in neurons and gives each account 10,000 a day free. The start page shows how many are left today. Each room also has its own budget, shown to its creator under the summary button; labels and summaries both draw on it. When either runs out there are no new summaries, but the chat carries on. A short chat's summary costs about five neurons.

The count uses the neurons or tokens Cloudflare reports for each call. It covers this deployment only, so if other apps on the account (or `npm run dev`) use neurons, Cloudflare may run out first. The app then shows none left, and tries again after an hour.

## Settings (`vars` in `wrangler.jsonc`)

| Name | Default | |
|---|---|---|
| `DAILY_ROOM_LIMIT` | 10 | New rooms a day, for everyone together |
| `HOURLY_ROOMS_PER_NETWORK` | 5 | New rooms an hour from one network |
| `DAILY_NEURONS` | 10000 | Neurons a day, for all rooms together |
| `ROOM_NEURONS` | 1000 | Neurons each room can use |
| `SUMMARY_MODEL` | `@cf/google/gemma-4-26b-a4b-it` | Must accept chat messages |

A room holds 60 people and 1,000 messages of up to 8,000 characters each.

### Your own rooms

The room limits don't apply to whoever has the owner key, and their rooms don't count towards the public total. The neuron budgets still do. After the first deploy, make a key and copy it to the clipboard (macOS):

```bash
openssl rand -hex 24 | tee >(pbcopy) | npx wrangler secret put OWNER_KEY
```

Then paste it at `/owner` on each device you use. The key stays in that browser. Run the command again to replace it everywhere.

## Privacy

This is not end-to-end encrypted. The server stores messages while the room is open and sends them to Workers AI for labels and summaries. Anyone with the link can read the room. The app's logs hold counts and errors, not chat text.

## Credits

[Atkinson Hyperlegible Next](https://github.com/googlefonts/atkinson-hyperlegible-next) (SIL Open Font License, in `public/fonts/`) and [qrcode-generator](https://github.com/kazuhikoarase/qrcode-generator) (MIT).
