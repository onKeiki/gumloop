# @onkeiki/gumloop

Connect a Gumloop agent to Keiki's [External Harness](https://onkeiki.com/docs/external-harness). The handler verifies Keiki's signed request, submits the text to Gumloop's Sessions API, and sends the resulting reply using Keiki's turn API.

The [order desk example](examples/order-desk) includes a Gumloop agent prompt, a Bun webhook server, and a persistent SQLite store. It sends replies through Keiki so customers can text the agent on iMessage or WhatsApp.

```sh
bun install --frozen-lockfile
cp examples/order-desk/.env.example examples/order-desk/.env
# Set the two agent IDs, Gumloop API key, and Keiki signing secret in the local .env.
bun run example
```

See the [example setup guide](examples/order-desk/README.md) to configure Keiki Push mode and try a follow-up message.

## Use in your own server

```sh
npm install @onkeiki/gumloop
```

Import `createGumloopHandler` from `@onkeiki/gumloop` and register it as the Keiki webhook endpoint. Run one handler instance per Keiki and Gumloop agent binding to serialize turns within a conversation. Implement `GumloopSessionStore` to store each opaque conversation key and its assigned Gumloop session ID.
