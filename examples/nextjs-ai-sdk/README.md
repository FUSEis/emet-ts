# Example: a Next.js agent on the AI SDK

A small spend assistant behind `POST /api/chat`, connected to Emet with `emet-sdk`. It mirrors emet-py's FastAPI example.

```sh
# Build the SDK once, from the repository root
npm install && npm run build
cd examples/nextjs-ai-sdk
npm install
EMET_APPLICATION_KEY=... npm run dev
```

Open http://localhost:3001, pick Maya or Theo, and ask a question. Or call the API directly:

```sh
curl -s localhost:3001/api/chat -H 'content-type: application/json' -H 'x-demo-user: maya@marlowhome.example' \
  -d '{"message": "What did we spend on paid search?", "thread_id": "thread-1"}'
```

- **Where Emet is set up.** `instrumentation-node.ts` passes `configure()` to the app's tracer provider, next to its other processors. The route, `app/api/chat/route.ts`, wraps the agent call in `turn()` and calls `flush()` in `after()`, so the turn is sent before a serverless function is frozen.
- **No model key needed.** `lib/scripted-model.ts` is a small scripted model that calls the spend tool and answers from its result, like a real model would. Swap in a real model, such as `openai("gpt-5")`, for real answers.
- **Without `EMET_APPLICATION_KEY`** the app logs "Emet is off" once and answers as usual.
- **The three values Emet needs are all in the server**: the user's email from `currentUser`, their Team's External ID from `lib/data.ts`, and the thread id the client names.
- **The last delivery result** is written to `.emet/last-delivery.json`. Create the `.emet` folder first: the SDK never creates it.
- **All data is made up**, for a fictional home goods retailer. The users belong to Teams with the External IDs `marketing` and `ecommerce`; create those in Emet, or change `lib/data.ts` to your own.
