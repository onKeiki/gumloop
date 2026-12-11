# Gumloop agent on Keiki

This Bun app connects one Gumloop agent to one Keiki External Harness agent. Gumloop runs the conversation and uses its configured connectors. Keiki receives and delivers messages on the connected channel.

## Try it

1. In Gumloop, create a custom agent named **Order desk** or use an existing agent. For a test without external tools, give it these instructions:

   > You are the order desk. Ask for an order reference if the customer hasn't given one. Remember the reference across messages in this chat. If asked about order status, explain that this demo has no order system. Keep replies under three sentences.

   Copy the Gumloop agent ID and create a [personal Gumloop API key](https://docs.gumloop.com/api-reference/authentication). Give its owner access to run the agent.
2. In Keiki, create an agent with **Bring your own agent**. Copy its agent ID and generate an External Harness signing secret. See the [External Harness setup](https://onkeiki.com/docs/external-harness#configure-an-agent).
3. From the repo root, install dependencies and copy the environment template. Fill in the two agent IDs, the signing secret, and the Gumloop API key before starting the example.

   ```sh
   bun install --frozen-lockfile
   cp examples/order-desk/.env.example examples/order-desk/.env
   # Fill in examples/order-desk/.env.
   bun run example
   ```

4. Expose port 8789 over HTTPS and configure the Keiki agent's Push dispatch URL to end in `/keiki/turn`. The [Keiki tunnel](https://onkeiki.com/docs/external-harness#push-through-a-tunnel) can register the URL for local development. With that script, set `PORT=8789` and `TURN_PATH=/keiki/turn`.
5. Use Keiki **Live Test** for a text reply, then connect an iMessage or WhatsApp line. Text “My order reference is 4731” and then “What reference did I give you?” The agent should answer with 4731. From another conversation, ask for the reference before providing one to verify isolation.

The example writes the conversation-to-session mapping to `sessions.sqlite` beside the server. For deployment, run one replica with a persistent disk and set `GUMLOOP_SESSION_DB` to a path on that disk. A restart preserves conversation mapping. An in-flight background turn can time out if the process exits before completion. Live Test uses a separate Gumloop session for each held-back turn and can still run the Gumloop agent's configured tools.

This example sends text and receives one text reply per turn. Gumloop approvals stay in Gumloop. For external-facing use, configure the agent's connectors and permissions for the people who will text it. The Gumloop API runs as the API key owner.
